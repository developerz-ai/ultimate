// A tab's `goto` and the navigate reply's timing, over a fake connection: the reply lands BEFORE
// the new document commits, so a `goto` that returned on the reply alone let every read after it
// answer the OLD document — a hover then belonged to the wrong page. A fragment jump has no load
// event to wait for, and must not wait for one.

import { describe, expect, test } from 'bun:test';
import type { CdpConnection, CdpResult } from '@ultimat3/scraping/cdp';
import { CdpCallFailedError, CdpTimeoutError } from '@ultimat3/scraping/cdp';
import { cdpE2eTab } from './cdp-e2e-page';

interface Call {
  readonly method: string;
  readonly params: Record<string, unknown>;
}

interface Deferred<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
}

const deferred = <T>(): Deferred<T> => {
  let resolve = (_value: T): void => undefined;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
};

/** One queued macrotask: every promise already resolved or chained has run. */
const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/**
 * A connection whose `Page.loadEventFired` waiter the test settles by hand, and whose
 * `Page.navigate` reply the test writes — or drops, which is what a render-process swap does: the
 * two halves of `goto`'s race, told apart.
 */
const fakeConnection = (
  reply: Record<string, unknown>,
  options: {
    readonly dropReply?: boolean;
    /** The reply is held until the test answers it: `navigate.resolve(...)`, or never. */
    readonly holdReply?: boolean;
    /** What `Page.getFrameTree` says the main frame holds: before the navigation, then after. */
    readonly frameLoaders?: readonly [string, string];
  } = {},
) => {
  const calls: Call[] = [];
  const load = deferred<boolean>();
  const navigate = deferred<CdpResult>();
  const connection: CdpConnection = {
    send(method, params = {}): Promise<CdpResult> {
      calls.push({ method, params });
      if (method === 'Page.getFrameTree') {
        const reads = calls.filter((call) => call.method === method).length;
        const loaderId = options.frameLoaders?.[reads === 1 ? 0 : 1];
        return Promise.resolve({ result: { frameTree: { frame: { loaderId } } } });
      }
      if (options.holdReply === true && method === 'Page.navigate') return navigate.promise;
      if (options.dropReply === true && method === 'Page.navigate') {
        return Promise.reject(
          new CdpCallFailedError({
            method: 'Page.navigate',
            detail: 'the reply never came back: the navigation swapped the render process',
          }),
        );
      }
      return Promise.resolve({ result: reply });
    },
    once: (method) => (method === 'Page.loadEventFired' ? load.promise : Promise.resolve(true)),
    on: () => () => undefined,
    close: () => undefined,
  };
  return { connection, calls, load, navigate };
};

const tabOn = (connection: CdpConnection) =>
  cdpE2eTab({
    connection,
    sessionId: 'session-1',
    targetId: 'target-1',
    loadTimeoutMs: 1_000,
    offline: () => Promise.resolve(),
  });

describe('cdpE2eTab · goto waits for the document the reply named', () => {
  test('a reply that names a new document waits for the load, not only for the reply', async () => {
    const { connection, calls, load } = fakeConnection({ loaderId: 'loader-1' });
    const page = tabOn(connection);

    let returned = false;
    const going = page.goto('http://app.test/next').then(() => {
      returned = true;
    });
    await settled();
    // The reply has arrived and named a new document; the load event has not fired yet.
    expect(returned).toBe(false);
    expect(calls.map((call) => call.method)).toEqual(['Page.getFrameTree', 'Page.navigate']);

    load.resolve(true);
    await going;
    expect(returned).toBe(true);
    expect(calls.map((call) => call.method)).toContain('Runtime.evaluate');
  });

  test('a reply with no loaderId is a fragment jump: it returns without waiting for a load', async () => {
    const { connection } = fakeConnection({});
    const page = tabOn(connection);
    let returned = false;
    const going = page.goto('http://app.test/next#section').then(() => {
      returned = true;
    });
    await settled();
    // No load event will arrive for a same-document jump — waiting for one would hang the tab.
    expect(returned).toBe(true);
    await going;
  });

  test('a reply that never arrives waits for the load, never for a fragment jump', async () => {
    // The DROPPED reply is the ordinary navigation, the one this waiter exists for: a
    // render-process swap loads the page, fires the load event and never answers the navigate
    // frame. Reading the absent reply as "no loaderId, so a fragment jump" returns on the page
    // being left (the same bug, on the case that was measured first).
    const { connection, load } = fakeConnection({}, { dropReply: true });
    const page = tabOn(connection);

    let returned = false;
    const going = page.goto('http://app.test/next').then(() => {
      returned = true;
    });
    await settled();
    expect(returned).toBe(false);

    load.resolve(true);
    await going;
    expect(returned).toBe(true);
  });

  test('a reply still pending when the load fires does not hold goto', async () => {
    // A rejection answers at once, so it cannot tell "raced" from "awaited the reply first":
    // only a reply that is still out when the load fires can.
    const { connection, load } = fakeConnection({}, { holdReply: true });
    const page = tabOn(connection);

    let returned = false;
    const going = page.goto('http://app.test/next').then(() => {
      returned = true;
    });
    load.resolve(true);
    await going;
    expect(returned).toBe(true);
  });
});

describe('cdpE2eTab · goto when no load fires inside the budget', () => {
  test('the named document never committed: X_CDP_TIMEOUT, never a pass on the old page', async () => {
    const { connection, load } = fakeConnection(
      { loaderId: 'loader-2' },
      { frameLoaders: ['loader-1', 'loader-1'] },
    );
    const going = tabOn(connection).goto('http://app.test/next');
    load.resolve(false);

    expect(
      await going.then(
        () => 'returned',
        (error: unknown) => error,
      ),
    ).toBeInstanceOf(CdpTimeoutError);
  });

  test('the named document committed and is only slow: goto settles, as for any slow page', async () => {
    const { connection, calls, load } = fakeConnection(
      { loaderId: 'loader-2' },
      { frameLoaders: ['loader-1', 'loader-2'] },
    );
    const going = tabOn(connection).goto('http://app.test/next');
    load.resolve(false);

    await going;
    expect(calls.map((call) => call.method)).toContain('Runtime.evaluate');
  });

  test('the waiter gave up before the reply came: the reply is still read, its refusal thrown', async () => {
    const { connection, load, navigate } = fakeConnection({}, { holdReply: true });
    const going = tabOn(connection).goto('http://unreachable.test/');
    load.resolve(false);
    await settled();
    navigate.resolve({ result: { errorText: 'net::ERR_NAME_NOT_RESOLVED' } });

    const thrown = await going.then(
      () => 'returned',
      (error: unknown) => error,
    );
    expect(thrown).toBeInstanceOf(CdpCallFailedError);
    expect((thrown as CdpCallFailedError).cause).toContain('ERR_NAME_NOT_RESOLVED');
  });

  test('a dropped reply and a frame still on the old document: the drop is thrown', async () => {
    // Nothing named a loader, so the frame BEFORE the send is the only comparison there is.
    const { connection, load } = fakeConnection(
      {},
      { dropReply: true, frameLoaders: ['loader-1', 'loader-1'] },
    );
    const going = tabOn(connection).goto('http://app.test/next');
    load.resolve(false);

    const thrown = await going.then(
      () => 'returned',
      (error: unknown) => error,
    );
    expect(thrown).toBeInstanceOf(CdpCallFailedError);
    expect((thrown as CdpCallFailedError).cause).toContain('swapped the render process');
  });

  test('a dropped reply and a frame that moved on: a slow page, so goto settles', async () => {
    const { connection, calls, load } = fakeConnection(
      {},
      { dropReply: true, frameLoaders: ['loader-1', 'loader-2'] },
    );
    const going = tabOn(connection).goto('http://app.test/next');
    load.resolve(false);

    await going;
    expect(calls.map((call) => call.method)).toContain('Runtime.evaluate');
  });
});
