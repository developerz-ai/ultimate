// A mocked call ends as the real one does: every abort below is put to a server on this machine and
// to a mock of the same answer, and both must say the same. Then the one answer the real `fetch`
// never hands back, a redirect it was asked to follow, which is said as a test warning.

import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { failureOf } from './failure-of';
import { redirectWarning } from './mock-answer';
import { allowHost, mockFetch, requestLog, resetNetwork, sealNetwork } from './sealed-network';
import { testName } from './test-types';

sealNetwork();
afterEach(resetNetwork);

/** `/slow` answers when it is let go, everything else at once. */
const held = Promise.withResolvers<void>();
/** Told each time a `/slow` call has reached whoever answers it, the server or the mock. */
let reached = (): void => undefined;
const server = Bun.serve({
  port: 0,
  fetch: async (request) => {
    if (new URL(request.url).pathname === '/slow') {
      reached();
      await held.promise;
    }
    return new Response('answered');
  },
});
afterAll(async () => {
  held.resolve();
  await server.stop(true);
});

/** One call to the real server, one to a mock that answers the same way. */
const DIALS: readonly (readonly [string, () => string])[] = [
  [
    'a real server',
    () => {
      allowHost(`localhost:${server.port}`);
      return `http://localhost:${server.port}`;
    },
  ],
  [
    'a mock',
    () => {
      mockFetch('https://vendor.test/slow', async () => {
        reached();
        await held.promise;
        return new Response('answered');
      });
      mockFetch('https://vendor.test/now', () => new Response('answered'));
      return 'https://vendor.test';
    },
  ],
];

const nameOf = (error: Error): string => `${error.name}: ${error.message}`;

for (const [dial, open] of DIALS) {
  describe(testName('unit', `an aborted fetch, asked of ${dial}`), () => {
    test('aborted before it was sent: refused with the abort’s own reason', async () => {
      const reason = new Error('the visitor left');
      const url = `${open()}/now`;
      expect(await failureOf(fetch(url, { signal: AbortSignal.abort(reason) }))).toBe(reason);
      const plain = await failureOf(fetch(url, { signal: AbortSignal.abort() }));
      expect(plain.name).toBe('AbortError');
    });

    test('aborted while it waits: refused then, whether or not an answer ever comes', async () => {
      const stop = new AbortController();
      const entered = new Promise<void>((resolve) => {
        reached = resolve;
      });
      const call = failureOf(fetch(`${open()}/slow`, { signal: stop.signal }));
      await entered;
      stop.abort();
      expect((await call).name).toBe('AbortError');
    });

    test('its deadline passes: a TimeoutError', async () => {
      const failure = await failureOf(fetch(`${open()}/slow`, { signal: AbortSignal.timeout(10) }));
      expect(failure.name).toBe('TimeoutError');
      expect(nameOf(failure)).toContain('timed out');
    });

    test('the signal of a Request counts as well as one in init', async () => {
      const request = new Request(`${open()}/slow`, { signal: AbortSignal.timeout(10) });
      expect((await failureOf(fetch(request))).name).toBe('TimeoutError');
    });

    test('a signal init leaves undefined is the Request’s own, and null is none', async () => {
      const url = `${open()}/now`;
      const reason = new Error('the visitor left');
      const request = () => new Request(url, { signal: AbortSignal.abort(reason) });
      const none = { signal: undefined } as unknown as RequestInit;
      expect(await failureOf(fetch(request(), none))).toBe(reason);
      expect((await fetch(request(), { signal: null })).status).toBe(200);
    });

    test('an abort after the answer changes nothing about it', async () => {
      const stop = new AbortController();
      const answer = await fetch(`${open()}/now`, { signal: stop.signal });
      const text = await answer.text();
      stop.abort();
      expect([answer.status, text]).toEqual([200, 'answered']);
    });
  });
}

describe(testName('unit', 'an aborted call to a mock'), () => {
  test('takes no answer from a list, and is in the log: the code did make it', async () => {
    mockFetch('https://vendor.test/a', [new Response('first'), new Response('second')]);
    await failureOf(fetch('https://vendor.test/a', { signal: AbortSignal.abort() }));
    expect(await (await fetch('https://vendor.test/a')).text()).toBe('first');
    expect(requestLog()).toHaveLength(2);
  });

  test('its handler aborts it, at once: refused, with an answer in hand or with none', async () => {
    const answers: readonly (() => Promise<Response>)[] = [
      () => new Promise<Response>(() => {}),
      async () => new Response('too late'),
    ];
    for (const answer of answers) {
      const stop = new AbortController();
      const reason = new Error('the visitor left');
      mockFetch('https://vendor.test/a', () => {
        stop.abort(reason);
        return answer();
      });
      expect(await failureOf(fetch('https://vendor.test/a', { signal: stop.signal }))).toBe(reason);
      resetNetwork();
    }
  });

  test('leaves no listener on a signal that outlives it', async () => {
    const stop = new AbortController();
    let listening = 0;
    const { addEventListener, removeEventListener } = stop.signal;
    stop.signal.addEventListener = (...args: Parameters<typeof addEventListener>) => {
      if (args[0] === 'abort') listening += 1;
      addEventListener.apply(stop.signal, args);
    };
    stop.signal.removeEventListener = (...args: Parameters<typeof removeEventListener>) => {
      if (args[0] === 'abort') listening -= 1;
      removeEventListener.apply(stop.signal, args);
    };
    mockFetch('https://vendor.test/a', () => new Response('ok'));
    for (let call = 0; call < 5; call += 1) {
      await fetch('https://vendor.test/a', { signal: stop.signal });
    }
    expect(listening).toBe(0);
  });
});

describe(testName('unit', 'a mocked redirect'), () => {
  const moved = (status: number) =>
    new Response(null, { status, headers: { location: 'https://vendor.test/next' } });
  const call = (redirect: RequestRedirect) => new Request('https://vendor.test/a', { redirect });

  test('is a warning where the call follows redirects: the real fetch never answers it', () => {
    for (const status of [301, 302, 303, 307, 308]) {
      const warning = redirectWarning(call('follow'), moved(status));
      expect(warning?.cause).toContain(`GET https://vendor.test/a was answered ${status}`);
      expect(warning?.cause).toContain('follows it');
      expect(warning?.fix).toContain("redirect: 'manual'");
      // The mock does not follow: the page at the end is the answer of the route that was called.
      expect(warning?.fix).toContain("mockFetch('https://vendor.test/a'");
      expect(warning?.fix).toContain('https://vendor.test/next');
    }
    expect(redirectWarning(call('error'), moved(302))?.cause).toContain('refuses it');
  });

  test('is none where the code asked to see it, and for a status that is no redirect', () => {
    expect(redirectWarning(call('manual'), moved(302))).toBeUndefined();
    expect(redirectWarning(call('follow'), new Response(null, { status: 304 }))).toBeUndefined();
    expect(redirectWarning(call('follow'), new Response(null, { status: 302 }))).toBeUndefined();
  });
});
