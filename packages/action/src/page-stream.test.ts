// A streamed call ends with the page that reads it. The failure first: a page kept for the back
// button kept its stream, so the handler went on for nobody and the connection stayed taken. Real
// Chrome, its cache and its connections: `packages/cli/e2e/stream-page-leave.e2e.test.ts`.

import { afterEach, describe, expect, test } from 'bun:test';
import { isUltimateError, userActor } from '@ultimat3/core';
import { defineHttpConfig, httpServer } from '@ultimat3/http';
import { allow } from '@ultimat3/policy';
import { t } from '@ultimat3/schema';
import { action } from './action';
import { installIdempotencyStore } from './adapter';
import { rpc } from './client';
import { toRoute } from './http';
import { memoryIdempotencyStore } from './idempotency-memory';

/** What `pagehide` and `pageshow` say: whether the page goes into the browser's cache, or out of it. */
const fire = (type: 'pagehide' | 'pageshow', persisted: boolean): void => {
  dispatchEvent(Object.assign(new Event(type), { persisted }));
};

/** How many listen for the page: each reads `persisted` once, and a page that is not kept ends none. */
const listening = (): number => {
  let asked = 0;
  const persisted = () => {
    asked += 1;
    return false;
  };
  dispatchEvent(Object.defineProperty(new Event('pagehide'), 'persisted', { get: persisted }));
  return asked;
};

/** Undone after each test: a handler still held, a store put in. */
const installed: (() => void)[] = [];
afterEach(() => {
  for (const release of installed.splice(0)) release();
});

/** One streaming action behind its real route: a word, a wait, a word, the total. */
function words(extra: { readonly idempotent?: true } = {}) {
  const held = Promise.withResolvers<void>();
  const ended = Promise.withResolvers<void>();
  installed.push(held.resolve);
  const seen = { runs: 0, signals: [] as AbortSignal[], ended: ended.promise };
  const sayWords = action({
    input: t.object({ n: t.number }),
    output: t.object({ total: t.number }),
    stream: t.object({ text: t.string }),
    policy: allow('words:say'),
    ...extra,
    async *handle({ input, ctx }) {
      seen.runs += 1;
      seen.signals.push(ctx.signal);
      try {
        yield { text: 'first' };
        await held.promise;
        yield { text: 'second' };
        return { total: input.n };
      } finally {
        ended.resolve();
      }
    },
  }).named('sayWords');
  const server = httpServer({
    routes: [toRoute(sayWords)],
    config: defineHttpConfig({ rateLimit: { scope: 'process' } }),
    hooks: { authenticate: () => userActor({ id: 'u1' }) },
  });
  const api = rpc<{ sayWords: typeof sayWords }>({
    baseUrl: 'http://dev.test',
    // As a browser's: the signal ends the body too, and the server hears its reader leave.
    fetch: async (url, init) => {
      const { signal, ...rest } = init;
      const headers = {
        ...Object.fromEntries(new Headers(init.headers)),
        origin: 'http://dev.test',
      };
      const answer = await server.fetch(new Request(url, { ...rest, headers }));
      const through = new TransformStream<Uint8Array, Uint8Array>();
      const body = answer.body?.pipeThrough(through, signal ? { signal } : {});
      return new Response(body, answer);
    },
  });
  return { api, sayWords, seen, release: held.resolve };
}

type SayWords = ReturnType<typeof words>['sayWords'];

const codeOf = (read: Promise<unknown>): Promise<unknown> =>
  read.then(
    () => expect.unreachable('the stream answered'),
    (error: unknown) => (isUltimateError(error) ? error.code : error),
  );

describe('a page that goes into the back/forward cache', () => {
  test('ends the stream it reads: its reader is told, and the handler hears it', async () => {
    const { api, seen } = words();
    const stream = api.sayWords.stream({ n: 2 });
    await stream.next();
    const waiting = codeOf(stream.next());
    fire('pagehide', true);
    expect(await waiting).toBe('X_ABORTED');
    expect(seen.signals[0]?.aborted).toBe(true);
    // Back on the page: the call can be made again, and is a call like the first.
    fire('pageshow', true);
    const again = api.sayWords.stream({ n: 2 });
    expect(await again.next()).toEqual({ done: false, value: { text: 'first' } });
    await again.return({ total: 0 });
  });

  test('tells a reader that was busy elsewhere at its next read', async () => {
    const { api } = words();
    const stream = api.sayWords.stream({ n: 2 });
    await stream.next();
    fire('pagehide', true);
    fire('pageshow', true);
    expect(await codeOf(stream.next())).toBe('X_ABORTED');
  });

  test('ends a call that has no answer yet', async () => {
    const api = rpc<{ sayWords: SayWords }>({
      baseUrl: 'http://dev.test',
      // What a browser does for a request nobody answered: some name no reason of the caller's.
      fetch: (_url, { signal }) =>
        new Promise((_resolve, reject) => {
          signal?.addEventListener('abort', () =>
            reject(new DOMException('The operation was aborted.', 'AbortError')),
          );
        }),
    });
    const waiting = codeOf(api.sayWords.stream({ n: 2 }).next());
    fire('pagehide', true);
    expect(await waiting).toBe('X_ABORTED');
  });

  // `idempotent: true` owes a keyed run its end, so the answer is there when the reader comes back.
  test('a call with an idempotency key is answered when it is made again, and ran once', async () => {
    installed.push(installIdempotencyStore(memoryIdempotencyStore()));
    const { api, seen, release } = words({ idempotent: true });
    const keyed = { idempotencyKey: 'summary-1' };
    const stream = api.sayWords.stream({ n: 2 }, keyed);
    await stream.next();
    const waiting = codeOf(stream.next());
    fire('pagehide', true);
    expect(await waiting).toBe('X_ABORTED');
    expect(seen.signals[0]?.aborted).toBe(false);
    release();
    await seen.ended;
    // The answer is kept once the handler has returned: every microtask of that, then the next call.
    await Bun.sleep(0);
    fire('pageshow', true);
    const again = await api.sayWords.stream({ n: 2 }, keyed).next();
    expect(again).toEqual({ done: true, value: { total: 2 } });
    expect(seen.runs).toBe(1);
  });
});

describe('and nothing else ends it', () => {
  test('a page that is not kept is left to the browser, which closes its connections', async () => {
    const { api, seen, release } = words();
    const stream = api.sayWords.stream({ n: 2 });
    await stream.next();
    fire('pagehide', false);
    expect(seen.signals[0]?.aborted).toBe(false);
    release();
    expect(await stream.next()).toEqual({ done: false, value: { text: 'second' } });
    expect(await stream.next()).toEqual({ done: true, value: { total: 2 } });
  });

  test("the caller's own signal still ends it, with the caller's own reason", async () => {
    const { api } = words();
    const mine = new AbortController();
    const stream = api.sayWords.stream({ n: 2 }, { signal: mine.signal });
    await stream.next();
    const waiting = codeOf(stream.next());
    const reason = new DOMException('closed the panel', 'AbortError');
    mine.abort(reason);
    expect(await waiting).toBe(reason);
  });

  // The page is put away before the reader asks again: what ended the stream first is what it hears.
  test("the caller's own reason stands when the page goes after it", async () => {
    const { api } = words();
    const mine = new AbortController();
    const stream = api.sayWords.stream({ n: 2 }, { signal: mine.signal });
    await stream.next();
    const reason = new DOMException('closed the panel', 'AbortError');
    mine.abort(reason);
    fire('pagehide', true);
    expect(await codeOf(stream.next())).toBe(reason);
  });

  test('one that answered, failed or was given up listens for the page no more', async () => {
    const before = listening();
    const { api, release } = words();
    const left = api.sayWords.stream({ n: 2 });
    await left.next();
    expect(listening()).toBe(before + 1);
    await left.return({ total: 0 });
    release();
    for await (const chunk of api.sayWords.stream({ n: 2 })) expect(chunk.text).toBeString();
    await codeOf(api.sayWords.stream({ n: 'two' as never }).next());
    expect(listening()).toBe(before);
  });

  // A `break` calls `return()`; a reader that only forgets its iterator never does.
  test.each(['page', 'caller'] as const)(
    'nor does one its reader forgot, once the %s ended it',
    async (by) => {
      const before = listening();
      const mine = new AbortController();
      const stream = words().api.sayWords.stream({ n: 2 }, { signal: mine.signal });
      await stream.next();
      expect(listening()).toBe(before + 1);
      if (by === 'page') fire('pagehide', true);
      else mine.abort();
      expect(listening()).toBe(before);
    },
  );
});
