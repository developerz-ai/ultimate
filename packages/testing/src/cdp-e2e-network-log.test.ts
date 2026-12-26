// One line per request, whatever number of sessions reports it (#1952). A service worker is attached
// once by the browser and once by every open page of its origin, and Chrome reports its traffic on
// each. Over the fake connection, which can put the reports and a detach in any order — the real
// count, against a server's, is `cdp-e2e-network-log.e2e.test.ts`.

import { describe, expect, test } from 'bun:test';
import { OWED_MAX } from './cdp-e2e-network-log';
import { cdpE2eSession } from './cdp-e2e-session';
import { fake } from './cdp-e2e-session-fake-fixture';

/** A session over the fake, and Chrome's side of it: attach, detach, and what each session reports. */
const browser = async () => {
  const { connection, emit } = fake();
  const session = await cdpE2eSession({ connection, loadTimeoutMs: 500 });
  return {
    session,
    attach: (sessionId: string, targetId: string, type = 'service_worker') =>
      emit('Target.attachedToTarget', { sessionId, targetInfo: { type, targetId } }),
    detach: (sessionId: string) => emit('Target.detachedFromTarget', { sessionId }),
    /** `redirectedAt`: a hop, with the time Chrome gives the redirect it follows; `null`: with none. */
    sends: (sessionId: string, requestId: string, path: string, redirectedAt?: number | null) =>
      emit(
        'Network.requestWillBeSent',
        {
          requestId,
          request: { method: 'GET', url: `http://app.test${path}` },
          ...(redirectedAt === undefined
            ? {}
            : { redirectResponse: { status: 302, responseTime: redirectedAt ?? undefined } }),
        },
        sessionId,
      ),
    opens: (sessionId: string, requestId: string, path: string) =>
      emit('Network.webSocketCreated', { requestId, url: `ws://app.test${path}` }, sessionId),
  };
};

const lines = (...paths: string[]): string[] => paths.map((path) => `GET http://app.test${path}`);

describe('the session’s network log', () => {
  test('a worker’s request is one line, whichever of its sessions reports it first', async () => {
    const { session, attach, sends } = await browser();
    attach('by-browser', 'sw');
    attach('by-page', 'sw');

    // As measured in Chrome: the browser's session is first for one request, the page's for the next.
    sends('by-browser', '7.1', '/import.js');
    sends('by-page', '7.1', '/import.js');
    sends('by-page', '7.2', '/a');
    sends('by-page', '7.3', '/b');
    sends('by-browser', '7.2', '/a');
    sends('by-browser', '7.3', '/b');

    expect(session.requests()).toEqual(lines('/import.js', '/a', '/b'));
  });

  test('each further tab of the origin adds a session, and no line', async () => {
    const { session, attach, sends } = await browser();
    const all = ['by-browser', 'by-tab-1', 'by-tab-2', 'by-tab-3'];
    for (const one of all) attach(one, 'sw');

    for (const one of all) sends(one, '7.1', '/a');

    expect(session.requests()).toEqual(lines('/a'));
  });

  for (const type of ['worker', 'shared_worker', 'service_worker']) {
    test(`a ${type}’s socket is counted once too`, async () => {
      const { session, attach, opens } = await browser();
      attach('one', 'w', type);
      attach('two', 'w', type);

      opens('two', '7.1', '/sync');
      opens('one', '7.1', '/sync');

      expect(session.sockets()).toEqual(['ws://app.test/sync']);
    });
  }

  test('the same address asked for again is another request', async () => {
    const { session, attach, sends } = await browser();
    attach('by-browser', 'sw');
    attach('by-page', 'sw');

    for (const requestId of ['7.1', '7.2']) {
      sends('by-browser', requestId, '/a');
      sends('by-page', requestId, '/a');
    }

    expect(session.requests()).toEqual(lines('/a', '/a'));
  });

  test('every hop of a redirect is a line, one that leads to its own address included', async () => {
    const { session, attach, sends } = await browser();
    attach('by-browser', 'sw');
    attach('by-page', 'sw');

    // Chrome keeps one request id over all the hops, and every session gives a hop the same time.
    for (const session of ['by-page', 'by-browser']) {
      sends(session, '7.1', '/login');
      sends(session, '7.1', '/login', 1_000.5);
      sends(session, '7.1', '/home', 1_001.5);
    }

    expect(session.requests()).toEqual(lines('/login', '/login', '/home'));
  });

  test('hops whose redirect has no time are told apart by how often each session reports them', async () => {
    const { session, attach, sends } = await browser();
    attach('by-browser', 'sw');
    attach('by-page', 'sw');

    for (const from of ['by-page', 'by-browser']) {
      sends(from, '7.1', '/login');
      sends(from, '7.1', '/login', null);
      sends(from, '7.1', '/login', null);
    }

    expect(session.requests()).toEqual(lines('/login', '/login', '/login'));
  });

  test('two targets are two senders, even under one request id', async () => {
    const { session, attach, sends } = await browser();
    attach('sw-session', 'sw');
    attach('shared-session', 'shared', 'shared_worker');

    sends('sw-session', '7.1', '/a');
    sends('shared-session', '7.1', '/a');

    expect(session.requests()).toEqual(lines('/a', '/a'));
  });

  describe('a session that goes away first', () => {
    for (const [gone, left] of [
      ['by-browser', 'by-page'],
      ['by-page', 'by-browser'],
    ] as const) {
      test(`${gone} detaches: what only ${left} reported is kept, and the rest follows`, async () => {
        const { session, attach, detach, sends } = await browser();
        attach('by-browser', 'sw');
        attach('by-page', 'sw');
        sends(gone, '7.1', '/before');
        sends(left, '7.1', '/before');
        // Sent as the tab closes: one session reports it, the other is gone before it does.
        sends(left, '7.2', '/between');
        detach(gone);
        sends(left, '7.3', '/after');

        expect(session.requests()).toEqual(lines('/before', '/between', '/after'));
      });

      test(`${gone} detaches: a request it did report is not a second line from ${left}`, async () => {
        const { session, attach, detach, sends } = await browser();
        attach('by-browser', 'sw');
        attach('by-page', 'sw');
        sends(gone, '7.1', '/between');
        detach(gone);
        sends(left, '7.1', '/between');
        sends(left, '7.2', '/after');

        expect(session.requests()).toEqual(lines('/between', '/after'));
      });
    }

    test('a redirect it saw the start of is finished by the other one', async () => {
      const { session, attach, detach, sends } = await browser();
      attach('by-browser', 'sw');
      attach('by-page', 'sw');
      // The page's session has its network domain on between the two hops of one request.
      sends('by-browser', '7.1', '/login');
      sends('by-page', '7.1', '/home', 1_000.5);
      detach('by-browser');

      expect(session.requests()).toEqual(lines('/login', '/home'));
    });

    // What the page's session never saw is no copy it owes: each hop back to one address is its own.
    test('a hop to the same address, seen by the other one alone, is not taken for a copy', async () => {
      const { session, attach, detach, sends } = await browser();
      attach('by-browser', 'sw');
      attach('by-page', 'sw');
      sends('by-browser', '7.1', '/login');
      sends('by-browser', '7.1', '/login', 1_000.5);
      detach('by-browser');
      sends('by-page', '7.1', '/login', 1_001.5);

      expect(session.requests()).toEqual(lines('/login', '/login', '/login'));
    });

    test('nor is one whose redirect has no time, nor the next like it', async () => {
      const { session, attach, detach, sends } = await browser();
      attach('by-browser', 'sw');
      attach('by-page', 'sw');
      sends('by-browser', '7.1', '/login');
      detach('by-browser');
      sends('by-page', '7.1', '/login', null);
      sends('by-page', '7.1', '/login', null);

      expect(session.requests()).toEqual(lines('/login', '/login', '/login'));
    });
  });

  test('a copy settles one report only: the next one alike is new again', async () => {
    const { session, attach, detach, sends } = await browser();
    attach('by-browser', 'sw');
    attach('by-page', 'sw');
    sends('by-page', '7.1', '/login');
    sends('by-browser', '7.1', '/login');
    // A second hop, to the same address, under the same id: only one session lives to report it.
    sends('by-browser', '7.1', '/login', 1_000.5);
    detach('by-page');

    expect(session.requests()).toEqual(lines('/login', '/login'));
  });

  test('a session is owed a copy for a while, not for good: the oldest is let go', async () => {
    const { session, attach, sends } = await browser();
    attach('by-browser', 'sw');
    attach('by-page', 'sw');
    // The page's session has its network domain off for all of these but the last.
    for (let id = 0; id <= OWED_MAX; id += 1)
      sends('by-browser', `7.${String(id)}`, `/${String(id)}`);
    expect(session.requests()).toHaveLength(OWED_MAX + 1);

    sends('by-page', `7.${String(OWED_MAX)}`, `/${String(OWED_MAX)}`);
    expect(session.requests()).toHaveLength(OWED_MAX + 1);
    sends('by-page', '7.0', '/0');
    expect(session.requests().at(-1)).toBe('GET http://app.test/0');
    expect(session.requests()).toHaveLength(OWED_MAX + 2);
  });

  test('a session attached to a worker already at work adds only what is new', async () => {
    const { session, attach, sends } = await browser();
    attach('by-browser', 'sw');
    sends('by-browser', '7.1', '/a');
    attach('by-page', 'sw');
    // Its network domain is not on yet: this one it never reports.
    sends('by-browser', '7.2', '/b');
    sends('by-page', '7.3', '/c');
    sends('by-browser', '7.3', '/c');

    expect(session.requests()).toEqual(lines('/a', '/b', '/c'));
  });
});
