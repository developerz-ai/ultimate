// When `deliverPush` answers: once the browser reports the push event as over, and how it ended.
// Chrome's reports are emitted by hand over the fake connection, in the orders measured in a real
// one (`cdp-e2e-push.e2e.test.ts` holds the same in a browser).

import { describe, expect, test } from 'bun:test';
import { pushDelivery } from './cdp-e2e-push';
import { drained, MIXED, ORIGIN, refusal, version } from './cdp-e2e-push-fixture';
import { fake, pushEvent } from './cdp-e2e-session-fake-fixture';

const TAB = 'tab-session';
/** `MIXED`'s one active registration on the origin. */
const ACTIVE = '3';
const NOT_GRANTED =
  "Uncaught (in promise) TypeError: Failed to execute 'showNotification' on 'ServiceWorkerRegistration': No notification permission has been granted for this origin.";

/** A profile whose push events the test reports, and what became of each push sent. */
const delivery = () => {
  const browser = fake({ serviceWorkers: MIXED, pushesEnd: false });
  const dispatchOnSend = new Set<string>();
  const deliver = pushDelivery({
    connection: {
      ...browser.connection,
      send(method, params = {}, sessionId, deadlineMs) {
        const answer = browser.connection.send(method, params, sessionId, deadlineMs);
        if (
          method === 'ServiceWorker.deliverPushMessage' &&
          typeof params['data'] === 'string' &&
          dispatchOnSend.delete(params['data'])
        ) {
          browser.emit(...pushEvent(ACTIVE, 'dispatched', params['data']), sessionId);
        }
        return answer;
      },
    },
    pageSessions: () => [TAB],
    timeoutMs: 5_000,
  });
  const report = (what: 'dispatched' | 'completed', value: string, id = ACTIVE, on = TAB): void =>
    browser.emit(...pushEvent(id, what, value), on);
  const worker = {
    error: (errorMessage: string, registrationId = ACTIVE): void =>
      browser.emit(
        'ServiceWorker.workerErrorReported',
        { errorMessage: { errorMessage, registrationId } },
        TAB,
      ),
    stops: (status = 'activated'): void =>
      browser.emit(
        'ServiceWorker.workerVersionUpdated',
        { versions: [{ ...version('13', ACTIVE, status), runningStatus: 'stopped' }] },
        TAB,
      ),
  };
  /** Sends `data` and answers once it is on its way: the push, and whether it has settled. */
  const send = async (data: string, timeoutMs?: number, dispatched = false) => {
    const before = browser.calls.length;
    // Dispatch before yielding to timers: a delayed drain can otherwise outlive the push's budget.
    if (dispatched) dispatchOnSend.add(data);
    const state = { settled: false };
    const pushed = deliver(
      { origin: ORIGIN, data, ...(timeoutMs === undefined ? {} : { timeoutMs }) },
      undefined,
    );
    const mark = (): void => {
      state.settled = true;
    };
    pushed.then(mark, mark);
    const sent = (): boolean =>
      browser.calls
        .slice(before)
        .some(
          (call) =>
            call.method === 'ServiceWorker.deliverPushMessage' && call.params['data'] === data,
        );
    while (!sent()) await drained();
    await drained();
    return { pushed, state };
  };
  return { ...browser, report, worker, send };
};

describe('deliverPush answers once the push event is over', () => {
  test('it records push events from before the push, on the tab it is delivered on', async () => {
    const { calls, report, send } = delivery();
    const { pushed } = await send('x');
    report('dispatched', 'x');
    report('completed', 'Success');
    await pushed;

    const asked = calls.filter((call) => call.method.startsWith('BackgroundService.'));
    expect(asked).toEqual([
      {
        method: 'BackgroundService.startObserving',
        params: { service: 'pushMessaging' },
        sessionId: TAB,
      },
      {
        method: 'BackgroundService.setRecording',
        params: { service: 'pushMessaging', shouldRecord: true },
        sessionId: TAB,
      },
    ]);
    // Recording is on before the push goes: an end Chrome never recorded would never be reported.
    expect(calls.map((call) => call.method).slice(-2)).toEqual([
      'BackgroundService.setRecording',
      'ServiceWorker.deliverPushMessage',
    ]);
  });

  test('not when the browser took it, nor when the worker was handed it: when it ended', async () => {
    const { report, send } = delivery();
    const { pushed, state } = await send('x');
    expect(state.settled).toBe(false);
    report('dispatched', 'x');
    await drained();
    expect(state.settled).toBe(false);
    report('completed', 'Success');
    await pushed;
  });

  test('another registration, another session and another service end nothing', async () => {
    const { report, emit, send } = delivery();
    const { pushed, state } = await send('x');
    report('completed', 'Success');
    report('dispatched', 'x');
    report('completed', 'Success', '1');
    report('completed', 'Success', ACTIVE, 'other-session');
    const [event, params] = pushEvent(ACTIVE, 'completed', 'Success');
    const sync = params['backgroundServiceEvent'] as Record<string, unknown>;
    emit(event, { backgroundServiceEvent: { ...sync, service: 'backgroundSync' } }, TAB);
    emit(event, params);
    await drained();
    expect(state.settled).toBe(false);
    report('completed', 'Success');
    await pushed;
  });

  test('an empty message is handed over with no payload', async () => {
    const { report, send } = delivery();
    const { pushed } = await send('');
    report('dispatched', '');
    report('completed', 'Success');
    await pushed;
  });

  test('two that overlap end together; one sent later is not ended by theirs', async () => {
    const { report, send } = delivery();
    const first = await send('same');
    const second = await send('same');
    report('dispatched', 'same');
    report('dispatched', 'same');
    report('completed', 'Success');
    await drained();
    // Which of the two ended is not something Chrome says.
    expect([first.state.settled, second.state.settled]).toEqual([false, false]);
    const third = await send('third');
    report('completed', 'Success');
    await Promise.all([first.pushed, second.pushed]);
    expect(third.state.settled).toBe(false);
    report('dispatched', 'third');
    report('completed', 'Success');
    await third.pushed;
  });
});

describe('a push that does not end well is X_TEST_PUSH_EVENT_FAILED', () => {
  test('refused work says the status and the error Chrome reports right after it', async () => {
    const { report, worker, send } = delivery();
    const { pushed } = await send('x');
    report('dispatched', 'x');
    report('completed', 'waitUntil Rejected');
    worker.error('Uncaught Error: another worker', '1');
    worker.error(NOT_GRANTED);

    const refused = await refusal(pushed);
    expect(refused.code).toBe('X_TEST_PUSH_EVENT_FAILED');
    expect(refused.cause).toContain('at "http://app.test/app/"');
    expect(refused.cause).toContain('ended its push event as "waitUntil Rejected"');
    expect(refused.cause).toContain('No notification permission has been granted');
    expect(refused.cause).not.toContain('another worker');
    expect(refused.fix).toStartWith('await grantPermissions(');
  });

  test('an error reported ahead of the end is in it too, once', async () => {
    const { report, worker, send } = delivery();
    const { pushed } = await send('x');
    worker.error('Uncaught Error: before the push');
    report('dispatched', 'x');
    worker.error(NOT_GRANTED);
    worker.error(NOT_GRANTED);
    report('completed', 'waitUntil Rejected');

    const { cause } = await refusal(pushed);
    expect(cause.match(/No notification permission/g)).toHaveLength(1);
    expect(cause).not.toContain('before the push');
  });

  test('a rejection the worker handled as well has no error to wait for', async () => {
    const { report, send } = delivery();
    const { pushed } = await send('x');
    report('dispatched', 'x');
    report('completed', 'waitUntil Rejected');
    expect((await refusal(pushed)).cause).toEndWith('it reported no error');
  });

  test('a listener that throws is refused, though Chrome calls the event a success', async () => {
    const { report, worker, send } = delivery();
    const { pushed } = await send('x');
    report('dispatched', 'x');
    worker.error('Uncaught TypeError: thrown in the listener');
    report('completed', 'Success');
    const { cause, fix } = await refusal(pushed);
    expect(cause).toContain('its push listener threw');
    expect(cause).toContain('thrown in the listener');
    expect(fix).toContain('scriptURL');
  });

  test('a rejection nobody handled elsewhere in the worker fails no push that ended well', async () => {
    const { report, worker, send } = delivery();
    const { pushed } = await send('x');
    report('dispatched', 'x');
    worker.error('Uncaught (in promise) Error: a cache warm-up');
    report('completed', 'Success');
    await pushed;
  });

  test('a worker stopped with the event running is refused; the version it replaced is not it', async () => {
    const { report, worker, send } = delivery();
    const { pushed, state } = await send('x');
    worker.stops();
    report('dispatched', 'x');
    worker.stops('redundant');
    await drained();
    expect(state.settled).toBe(false);
    worker.stops();
    expect((await refusal(pushed)).cause).toContain('stopped while its push event was running');
  });

  test('one not over by the deadline says whether the worker was handed it', async () => {
    const { send } = delivery();
    const unseen = await send('x', 60);
    expect((await refusal(unseen.pushed)).cause).toContain(
      'had not handed it the event within 60ms',
    );
    const running = await send('y', 60, true);
    const late = await refusal(running.pushed);
    expect(late.cause).toContain('had not ended within 60ms');
    expect(late.fix).toContain('timeoutMs: 120 ');
  });

  test('a closed tab’s pushes are forgotten: its session starts afresh', async () => {
    const { report, emit, send } = delivery();
    const hung = await send('hung', 30);
    report('dispatched', 'hung');
    await refusal(hung.pushed);
    emit('Target.detachedFromTarget', { sessionId: TAB });

    const { pushed } = await send('x');
    report('dispatched', 'x');
    report('completed', 'Success');
    await pushed;
  });
});
