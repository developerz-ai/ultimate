// Single responsibility: the refusals of `deliverPush(session, …)` (`cdp-e2e-push.ts`): no worker to
// push to, more than one, and a push that was sent and did not end well. Their CODES are declared in
// `errors.ts`, the package's registry, which re-exports these classes (split at its 500-line ceiling).

import { renderCauseValue, UltimateError } from '@ultimat3/core';
import type { PushFailure } from './cdp-push-end';

/** One registration a refusal reports: its scope (origin and path only) and its state. */
export interface ReportedRegistration {
  readonly scope: string;
  /** `deleted`, `no version`, or its versions' states joined by `/`. */
  readonly state: string;
}

const REGISTER_AND_PUSH =
  'await tab.evaluate("navigator.serviceWorker.register(\'/sw.js\').then(() => navigator.serviceWorker.ready)"); await deliverPush(session, { origin, data })';

/**
 * `deliverPush(session, { origin })` found no service worker to deliver to: none on that origin
 * (and scope) that is not deleted and has an activated version, by its budget — or nothing to look
 * in: an `origin` that is not one, or no open tab. Refused before `ServiceWorker.deliverPushMessage`
 * is sent: Chrome accepts that call for an origin or an id it does not know and delivers nothing,
 * so a silent send would read as a delivered push. Only the requested origin's registrations are
 * reported, as origin and path.
 */
export type PushNoActiveWorker =
  | { readonly reason: 'not-an-origin' }
  | { readonly reason: 'no-tab' }
  | {
      readonly reason: 'none-active';
      readonly origin: string;
      readonly scope: string | undefined;
      readonly seen: readonly ReportedRegistration[];
      readonly budgetMs: number;
    };

const noActiveWorker = (input: PushNoActiveWorker): { cause: string; fix: string } => {
  if (input.reason === 'not-an-origin') {
    return {
      cause:
        'deliverPush was given an origin that is not a URL origin (scheme://host[:port]), or a scope that is not a URL; nothing was sent',
      fix: 'await deliverPush(session, { origin: new URL(tab.url()).origin, data })',
    };
  }
  if (input.reason === 'no-tab') {
    return {
      cause:
        'deliverPush found no open tab to read service worker registrations from; nothing was sent',
      fix: 'const tab = await session.newTab(); await tab.goto(appUrl); await tab.evaluate("navigator.serviceWorker.register(\'/sw.js\').then(() => navigator.serviceWorker.ready)"); await deliverPush(session, { origin, data })',
    };
  }
  const reported =
    input.seen.length === 0
      ? 'no registration'
      : input.seen.map((one) => `${renderCauseValue(one.scope)} (${one.state})`).join(', ');
  const where = input.scope === undefined ? '' : ` at scope ${renderCauseValue(input.scope)}`;
  return {
    cause: `no active service worker on ${renderCauseValue(input.origin)}${where} within ${String(input.budgetMs)}ms; the browser reported ${reported} on that origin. A page there registers one before the push; nothing was sent`,
    fix: REGISTER_AND_PUSH,
  };
};

export class PushNoActiveWorkerError extends UltimateError {
  constructor(input: PushNoActiveWorker) {
    super({ code: 'X_TEST_PUSH_NO_ACTIVE_WORKER', ...noActiveWorker(input) });
  }
}

/**
 * `deliverPush(session, { origin })` with no `scope` found more than one active worker on the
 * origin — a root worker and a scoped one. Picking one would run a listener the test did not mean,
 * and the push would still read as delivered.
 */
export class PushWorkerAmbiguousError extends UltimateError {
  constructor(input: { readonly origin: string; readonly scopes: readonly string[] }) {
    super({
      code: 'X_TEST_PUSH_WORKER_AMBIGUOUS',
      cause: `${String(input.scopes.length)} active service workers on ${renderCauseValue(input.origin)}: ${input.scopes.map(renderCauseValue).join(', ')}; a push naming only the origin cannot choose, so nothing was sent`,
      fix: "await deliverPush(session, { origin, scope: '<one of the scopes the cause names>', data })",
    });
  }
}

/** How a push that WAS sent failed: as Chrome ended its event, or not ended by the budget. */
export type PushEventFailure =
  | PushFailure
  | {
      readonly reason: 'late';
      /** Whether Chrome reported the event as handed to the worker. */
      readonly dispatched: boolean;
      readonly errors: readonly string[];
      readonly budgetMs: number;
    };

const whatFailed = (failure: PushEventFailure): string => {
  switch (failure.reason) {
    case 'status':
      return `the browser ended its push event as ${renderCauseValue(failure.status)}`;
    case 'threw':
      return 'its push listener threw';
    case 'stopped':
      return 'it stopped while its push event was running';
    case 'late':
      return failure.dispatched
        ? `its push event had not ended within ${String(failure.budgetMs)}ms (this one, or an earlier one still running there)`
        : `the browser had not handed it the event within ${String(failure.budgetMs)}ms`;
  }
};

/** Chrome's words for a `showNotification` the origin has no permission for. */
const NO_PERMISSION = 'No notification permission has been granted';

const eventFix = (failure: PushEventFailure): string => {
  if (failure.errors.some((error) => error.includes(NO_PERMISSION))) {
    return "await grantPermissions(session, { origin, permissions: ['notifications'] }); await deliverPush(session, { origin, data })";
  }
  if (failure.reason === 'late') {
    return `await deliverPush(session, { origin, data, timeoutMs: ${String(failure.budgetMs * 2)} }) — if the listener was still at work; one that gives waitUntil a promise nothing settles never ends`;
  }
  return 'await tab.evaluate("navigator.serviceWorker.ready.then((ready) => ready.active.scriptURL)") — the script whose push listener to fix';
};

/**
 * `deliverPush(session, …)` sent the message and the worker's `push` event did not end well: the
 * listener threw or its `waitUntil` work was refused, the worker stopped, or nothing had ended by
 * the budget. The worker's own uncaught errors are the cause's last words: a refused
 * `showNotification` says there that the origin has no permission.
 */
export class PushEventFailedError extends UltimateError {
  constructor(input: { readonly scope: string; readonly failure: PushEventFailure }) {
    const { errors } = input.failure;
    const said =
      errors.length === 0
        ? 'it reported no error'
        : `it reported ${errors.map(renderCauseValue).join(', ')}`;
    super({
      code: 'X_TEST_PUSH_EVENT_FAILED',
      cause: `the service worker at ${renderCauseValue(input.scope)} was sent the push, and ${whatFailed(input.failure)}; ${said}`,
      fix: eventFix(input.failure),
    });
  }
}
