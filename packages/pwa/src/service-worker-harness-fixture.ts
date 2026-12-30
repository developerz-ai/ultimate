/**
 * The stand-in worker realm every `service-worker-*` suite runs the emitted `sw.js` in: stub
 * `caches` (whose `put` reads the whole body, as the real one does), a scriptable `fetch`, window
 * clients, and the install / activate / fetch / message events. Test-only — excluded from the
 * tarball by the `-fixture.ts` negation in `package.json`'s `files`.
 */

import { expect } from 'bun:test';
import { BUILD_ID_HEADER } from '@ultimat3/core';
import type { ServiceWorkerConfig } from './service-worker';

export const config: ServiceWorkerConfig = {
  offline: { fallback: '/offline' },
  capabilities: { push: false, backgroundSync: false, badging: false },
  vapid: { publicKey: 'BKxDemo', subject: 'mailto:ops@example.test' },
};

export type SwListener = (event: SwEvent) => void;

export interface SwEvent {
  readonly request?: Request;
  /** A navigation's preload — the request the browser made while the worker booted. */
  readonly preloadResponse?: Promise<Response | undefined>;
  /** What a `postMessage` from a window delivers — the payload, not a wrapper. */
  readonly data?: unknown;
  /** The window that posted a message, when a test wants its reply. */
  readonly source?: { postMessage(data: unknown): void };
  waitUntil(work: Promise<unknown>): void;
  respondWith(work: Promise<Response>): void;
}

export const SW_ORIGIN = 'https://app.test';

/** A service worker resolves a relative URL against its scope; Bun's global `Request` cannot. */
export class SwRequest extends Request {
  constructor(input: Request | string, init?: RequestInit) {
    super(typeof input === 'string' ? new URL(input, SW_ORIGIN).href : input, init);
  }
}

/**
 * A top-level navigation. `mode: 'navigate'` cannot be passed to a `Request` constructor — only the
 * browser makes one — so the stand-in reports it; the offline document is chosen on it.
 */
export class NavigationRequest extends SwRequest {
  override get mode(): RequestMode {
    return 'navigate';
  }
}

/**
 * Keyed by absolute URL, exactly as `Cache` is with `ignoreSearch` at its default `false`, and a
 * stored `Vary` is honoured: a hit has to ask with the headers the copy was stored under. So one URL
 * holds a copy per variant, told apart in the key's fragment: `…/about#accept-language=fr`. That is
 * the specification; Chrome keeps one copy per URL, the last one stored.
 */
export class StubCache {
  readonly entries = new Map<string, Response>();
  /** The headers each entry was stored under, which its `Vary` is read against. */
  readonly #askedWith = new Map<string, Headers>();
  /**
   * Keys stored from a response that was `redirected`. A browser refuses such an entry as the
   * answer to a navigation (redirect mode `manual`): the tab gets a network error, not the page.
   */
  readonly redirected = new Set<string>();
  #fetch: (request: Request) => Promise<Response>;

  constructor(fetcher: (request: Request) => Promise<Response>) {
    this.#fetch = fetcher;
  }

  #key(request: Request | string): string {
    return typeof request === 'string' ? new URL(request, SW_ORIGIN).href : request.url;
  }

  /** The keys of the copies that answer this request, which are also what a `put` replaces. */
  #held(request: Request | string, ignoreVary = false): string[] {
    const url = this.#key(request);
    const asked = headersOf(request);
    return [...this.entries].flatMap(([key, held]) => {
      if (key !== url && !key.startsWith(`${url}#`)) return [];
      const stored = this.#askedWith.get(key) ?? new Headers();
      const answers = (name: string): boolean => asked.get(name) === stored.get(name);
      return ignoreVary || varyOf(held).every(answers) ? [key] : [];
    });
  }

  async match(
    request: Request | string,
    options: { readonly ignoreVary?: boolean } = {},
  ): Promise<Response | undefined> {
    const [first] = this.#held(request, options.ignoreVary);
    // A clone, as the real `Cache` hands out: one stored entry answers many requests.
    return first === undefined ? undefined : this.entries.get(first)?.clone();
  }

  /** Reads the WHOLE body before it resolves, as the real `Cache.put` does. */
  async put(request: Request | string, response: Response): Promise<void> {
    const bytes = await response.arrayBuffer();
    // Delete, then set: the real `put` drops the matching entry and appends the new one, so a
    // re-stored URL moves to the END of `keys()` — the order the pages cache's eviction reads.
    for (const old of this.#held(request)) this.#drop(old);
    const asked = headersOf(request);
    const variant = varyOf(response).filter((name) => asked.has(name));
    const key = [this.#key(request), variant.map((name) => `${name}=${asked.get(name)}`).join('&')]
      .filter((part) => part !== '')
      .join('#');
    this.#askedWith.set(key, asked);
    if (response.redirected) this.redirected.add(key);
    this.entries.set(
      key,
      new Response(bytes, { status: response.status, headers: response.headers }),
    );
  }

  /** Every copy that answers this request. Another variant of the page stays, unless told not to. */
  async delete(
    request: Request | string,
    options: { readonly ignoreVary?: boolean } = {},
  ): Promise<boolean> {
    const held = this.#held(request, options.ignoreVary);
    for (const key of held) this.#drop(key);
    return held.length > 0;
  }

  /** An entry goes with what is known of it. */
  #drop(key: string): void {
    this.entries.delete(key);
    this.#askedWith.delete(key);
    this.redirected.delete(key);
  }

  /** Insertion order, oldest first, as the real `Cache.keys()` answers: each as it was asked. */
  async keys(): Promise<Request[]> {
    return [...this.entries.keys()].map(
      (key) => new Request(key.replace(/#.*$/, ''), { headers: this.#askedWith.get(key) ?? {} }),
    );
  }

  /** All-or-nothing, like the real one: a non-ok response rejects the whole install. */
  async addAll(requests: readonly Request[]): Promise<void> {
    const responses = await Promise.all(requests.map((request) => this.#fetch(request)));
    responses.forEach((response, i) => {
      if (!response.ok) throw new TypeError('addAll: request failed');
      const request = requests[i];
      if (request !== undefined) this.entries.set(request.url, response);
    });
  }
}

const headersOf = (request: Request | string): Headers =>
  typeof request === 'string' ? new Headers() : request.headers;

const varyOf = (response: Response): readonly string[] =>
  response.headers.get('vary')?.match(/[^\s,]+/g) ?? [];

/** What the server says: nothing for its own page, or a promise, rejected when nobody answers. */
type Answer = (request: Request) => Response | undefined | Promise<Response>;

/** What `fetch` answers after following a redirect: the target's bytes, flagged `redirected`. */
export function redirectedResponse(body: string, to = ''): Response {
  return flagRedirected(new Response(body, { status: 200 }), to);
}

/** A clone of a redirected response is redirected too, as a browser's is. */
function flagRedirected(response: Response, to: string): Response {
  const clone = response.clone.bind(response);
  Object.defineProperty(response, 'redirected', { value: true });
  Object.defineProperty(response, 'url', { value: to });
  Object.defineProperty(response, 'clone', { value: () => flagRedirected(clone(), to) });
  return response;
}

export function swHarness() {
  const fetched: string[] = [];
  /** The `x-ultimate-build` each proxied request carried, in order. `null` means unstamped. */
  const stamps: (string | null)[] = [];
  const messages: unknown[] = [];
  const windows: string[] = [];
  /** What the worker's events still wait for. */
  const extended = new Set<Promise<unknown>>();
  /**
   * `waitUntil` calls a real browser REFUSES: after the fetch event's `respondWith` settled with no
   * extension still pending, `waitUntil` throws `InvalidStateError` and the worker may be killed
   * with the work unfinished. This harness used to accept it, so a strategy extending its event too
   * late passed every test. Recorded here AND thrown, as the browser throws.
   */
  const lateWaitUntil: string[] = [];
  /** How many times the worker called `self.skipWaiting()` — the install block must, once. */
  let skippedWaiting = 0;
  /** How many times the worker enabled navigation preload — the activate block must, once. */
  let preloadEnabled = 0;
  /** Requests in flight right now, and the most there ever were — the install fill's throttle. */
  let inFlight = 0;
  let maxInFlight = 0;
  let slow = false;
  let offline = false;
  /** The worker's clock, which a test moves. It never moves by itself, and neither do its timers. */
  let now = Date.UTC(2026, 11, 24, 10);
  let timers: { readonly at: number; readonly run: () => void }[] = [];
  const setTimer = (run: () => void, ms: number): void => {
    timers.push({ at: now + ms, run });
  };
  let respond: Answer | undefined;
  const fetcher = async (request: Request | string): Promise<Response> => {
    // A worker resolves a bare string against its own scope, so the stub must too — otherwise an
    // emitted call passing a path rather than a `Request` would fail here on `new URL`, which reads
    // as a broken worker rather than a broken harness.
    const url = typeof request === 'string' ? new URL(request, SW_ORIGIN).href : request.url;
    fetched.push(url);
    stamps.push(typeof request === 'string' ? null : request.headers.get(BUILD_ID_HEADER));
    if (slow) {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      // A real turn of the event loop, so every request the worker started together overlaps.
      await new Promise((resolve) => setTimeout(resolve, 1));
      inFlight -= 1;
    }
    if (offline) throw new TypeError('network down');
    if (respond !== undefined && typeof request !== 'string') {
      const scripted = respond(request);
      if (scripted !== undefined) return scripted;
    }
    return new Response(`bytes for ${new URL(url).pathname}`, { status: 200 });
  };

  const caches = new Map<string, StubCache>();
  /** What each listing of the caches waits for before it answers with the names there are by then. */
  let listing: () => Promise<void> = async () => {};
  /** What the worker waits for before it is told which windows there are. */
  let findingWindows: () => Promise<void> = async () => {};
  const cacheStorage = {
    async open(name: string): Promise<StubCache> {
      const existing = caches.get(name);
      if (existing !== undefined) return existing;
      const created = new StubCache(fetcher);
      caches.set(name, created);
      return created;
    },
    async keys(): Promise<string[]> {
      await listing();
      return [...caches.keys()];
    },
    async delete(name: string): Promise<boolean> {
      return caches.delete(name);
    },
  };

  const listeners = new Map<string, SwListener>();
  const self = {
    location: { origin: SW_ORIGIN },
    addEventListener(type: string, listener: SwListener): void {
      listeners.set(type, listener);
    },
    clients: {
      claim: async (): Promise<void> => undefined,
      // One window by default, with no URL; `openWindows` names the pages the worker controls.
      matchAll: async () => {
        await findingWindows();
        return (windows.length === 0 ? [undefined] : windows).map((url) => ({
          url,
          postMessage: (data: unknown): void => void messages.push(data),
        }));
      },
    },
    skipWaiting: async (): Promise<void> => {
      skippedWaiting += 1;
    },
    registration: {
      navigationPreload: {
        enable: async (): Promise<void> => {
          preloadEnabled += 1;
        },
      },
    },
  };

  return {
    caches,
    fetched,
    stamps,
    messages,
    goOffline: (): void => {
      offline = true;
    },
    goOnline: (): void => {
      offline = false;
    },
    listAfter: (wait: () => Promise<void>): void => {
      listing = wait;
    },
    findWindowsAfter: (wait: () => Promise<void>): void => {
      findingWindows = wait;
    },
    advance: (ms: number): void => {
      now += ms;
      const due = timers.filter((timer) => timer.at <= now);
      timers = timers.filter((timer) => timer.at > now);
      for (const timer of due) timer.run();
    },
    answerWith: (fn: Answer): void => {
      respond = fn;
    },
    /** `realm` stands in for more of the worker's globals, where a test looks at what it keeps. */
    load(source: string, realm: Readonly<Record<string, unknown>> = {}): void {
      const names = ['self', 'caches', 'fetch', 'Request', 'Date', 'setTimeout'];
      names.push(...Object.keys(realm));
      const factory = new Function(...names, source) as (
        scope: typeof self,
        storage: typeof cacheStorage,
        fetcher: (request: Request | string) => Promise<Response>,
        request: typeof SwRequest,
        date: { now(): number },
        timer: typeof setTimer,
        ...more: readonly unknown[]
      ) => void;
      const clock = { now: () => now };
      factory(self, cacheStorage, fetcher, SwRequest, clock, setTimer, ...Object.values(realm));
    },
    openWindows(...urls: string[]): void {
      windows.push(...urls);
    },
    async activate(): Promise<void> {
      let work: Promise<unknown> = Promise.resolve();
      listeners.get('activate')?.({
        waitUntil: (p) => {
          work = p;
        },
        respondWith: () => undefined,
      });
      await work;
    },
    async install(): Promise<void> {
      let work: Promise<unknown> = Promise.resolve();
      listeners.get('install')?.({
        waitUntil: (p) => {
          work = p;
        },
        respondWith: () => undefined,
      });
      await work;
    },
    lateWaitUntil,
    skippedWaiting: (): number => skippedWaiting,
    preloadEnabled: (): number => preloadEnabled,
    /** Every fetch takes a turn of the event loop from here on, so concurrency is observable. */
    slowNetwork: (): void => {
      slow = true;
    },
    maxInFlight: (): number => maxInFlight,
    /** The response, as the page receives it — the cache copy is NOT awaited, see `settled`. */
    async respond(
      asked: string | SwRequest,
      navigate = false,
      preload?: Promise<Response | undefined>,
    ): Promise<Response> {
      const path = typeof asked === 'string' ? asked : new URL(asked.url).pathname;
      let answer: Promise<Response> | undefined;
      let finished = false;
      let pending = 0;
      listeners.get('fetch')?.({
        request: navigate ? new NavigationRequest(asked) : new SwRequest(asked),
        ...(preload === undefined ? {} : { preloadResponse: preload }),
        waitUntil: (p) => {
          if (finished && pending === 0) {
            lateWaitUntil.push(path);
            throw new DOMException('the event handler is already finished', 'InvalidStateError');
          }
          pending += 1;
          extended.add(p);
          const done = (): void => {
            pending -= 1;
            extended.delete(p);
          };
          p.then(done, done);
        },
        respondWith: (p) => {
          answer = p;
        },
      });
      if (answer === undefined) expect.unreachable(`no handler answered ${path}`);
      const response = await answer;
      finished = true;
      return response;
    },
    /** A top-level navigation, answered and settled — what the offline document is chosen for. */
    async respondNavigate(
      path: string,
      preload?: Promise<Response | undefined>,
    ): Promise<Response> {
      const answer = await this.respond(path, true, preload);
      await this.settled();
      return answer;
    },
    /**
     * Every `waitUntil` the worker has extended its events with, settled — the cache writes, and what
     * was added while those were waited for. From here on a browser may stop the worker.
     */
    async settled(): Promise<void> {
      while (extended.size > 0) await Promise.allSettled(extended);
    },
    /** A request whose cache writes have landed before it returns — what most tests assert on. */
    async request(asked: string | SwRequest): Promise<Response> {
      const answer = await this.respond(asked);
      await this.settled();
      return answer;
    },
    /** A `postMessage` from a window, awaited through the handler's own `waitUntil`. */
    async message(data: unknown, reply?: (data: unknown) => void): Promise<void> {
      let work: Promise<unknown> = Promise.resolve();
      listeners.get('message')?.({
        data,
        ...(reply === undefined ? {} : { source: { postMessage: reply } }),
        waitUntil: (p) => {
          work = p;
        },
        respondWith: () => undefined,
      });
      await work;
    },
  };
}
