// The fixture the five `client-navigation-*.e2e.test.ts` suites share, one browser and a tab each:
// the client router (`@ultimat3/render/navigation`) as the CLI builds it, served by
// `@ultimat3/http`'s REAL pipeline — its navigation gate, its redirect hand-over, its build check
// and an ENFORCED content security policy — over documents shaped like `runtime-render.ts`'s. Every
// route counts its own executions in `ran`: the claim is that a GET some app records evidence on
// runs exactly once, a prefetch runs nothing a route did not opt into, and a POST is never sent
// twice. One server per test process, `unref`'d: the suites share it, and none stops it.

import { afterAll, beforeAll, expect } from 'bun:test';
// why: Bun has no file-URL-to-path API; the router's entry is located beside this file.
import { fileURLToPath } from 'node:url';
import type { Route, RouteNavigation } from '@ultimat3/http';
import { cspHashSource, defineHttpConfig, httpServer, redirect } from '@ultimat3/http';
import type { IslandDirective } from '@ultimat3/render';
import {
  clientNavigationTags,
  emitIslandAttributes,
  emitIslandProps,
  HYDRATE_RUNTIME_BODIES,
  hydrateRuntime,
  renderHead,
} from '@ultimat3/render';
import { findChrome } from '@ultimat3/scraping/cdp';
import type { E2eBrowser, E2eBrowserLease, E2eTab } from '@ultimat3/testing';
import {
  E2E_BROWSER_OPEN_MS,
  E2E_TAB_OPEN_MS,
  leaseE2eBrowser,
  openE2eBrowser,
  openE2eBrowserIfAvailable,
} from '@ultimat3/testing';
import { buildNavigationScript } from '../src/worker-bundle';
import { missingRoute, purposeOf } from './client-navigation-purpose-fixture';

const ENTRY = fileURLToPath(new URL('../../render/src/navigation-entry.ts', import.meta.url));
const script = await buildNavigationScript(process.cwd(), { entry: ENTRY });
if (script === undefined) expect.unreachable('the client router did not build');
export const BUILD = 'b1';
export const APP = 'web:app';

/** Every island mounts by writing its name and returns a disposer that records it. */
const ISLAND = `export function mount(el, props) {
  (window.__mounts = window.__mounts || []).push(props.name);
  if (props.name === 'pending') return new Promise(resolve => { window.__finishHeld = resolve; });
  el.textContent = 'mounted:' + props.name;
  return () => (window.__disposed = window.__disposed || []).push(props.name);
}`;
const islandMarkup = (name: string, hold = false): { html: string; directive: IslandDirective } => {
  const directive: IslandDirective = {
    islandId: `island-${name}`,
    strategy: 'idle',
    entry: '/island.js',
    props: { name },
    hold,
  };
  return {
    directive,
    html: `<div ${emitIslandAttributes(directive)}>${emitIslandProps(directive)}server:${name}</div>`,
  };
};

interface Doc {
  readonly title: string;
  readonly path: string;
  readonly surface?: string;
  readonly head?: string;
  readonly body?: string;
  readonly islands?: readonly string[];
  readonly holdIslands?: boolean;
  /** `ultimate-scope`: the principal this document was rendered for. */
  readonly scope?: string;
  /** `false` for a `navigation: 'document'` page: `runtime-render.ts` names no router on it. */
  readonly router?: boolean;
}

/** The persisted shell: a nav whose current item carries `aria-current` and the class that styles it. */
const shell = (path: string, island: string): string =>
  `<aside data-x-persist="shell" id="kept"><nav>${['/a', '/b']
    .map((href) =>
      href === path
        ? `<a href="${href}" class="on" aria-current="page">${href}</a>`
        : `<a href="${href}">${href}</a>`,
    )
    .join('')}</nav>${island}</aside>`;

const LINKS = [
  ['to-a', '/a'],
  ['to-b', '/b'],
  ['to-site', '/site'],
  ['to-json', '/data.json'],
  ['to-missing', '/missing'],
  ['to-slow', '/slow'],
  ['to-eager', '/eager'],
  ['to-eager-ns', '/eager-ns'],
  ['to-flaky', '/flaky'],
  ['to-evidence', '/evidence'],
  ['to-download', '/download'],
  ['to-doc', '/doc'],
  ['to-boom', '/boom'],
]
  .map(([id, href]) => `<a id="${id}" href="${href}">${id}</a>`)
  .join(' ');

const FORMS =
  '<form id="search" action="/search"><input name="q" aria-label="Search" value="tutela"></form>' +
  '<form id="post" method="post" action="/submit"><input name="name" aria-label="Name" value="ada"></form>' +
  '<form id="export" method="post" action="/export"><input name="id" aria-label="Export id" value="7"></form>' +
  '<form id="pay" method="post" action="/pay"><input name="amount" aria-label="Amount" value="1"></form>' +
  '<form id="switch" method="post" action="/switch"><input name="to" aria-label="Switch to" value="member:2"></form>';

/** An app's own inline head script, admitted by hash like every inline script under the CSP. */
export const INLINE_HEAD = 'window.__inlineRan = (window.__inlineRan || 0) + 1;';

/** The document shape `runtime-render.ts` emits: head tags, then body, then the runtime. */
const documentOf = (doc: Doc): string => {
  const kept = islandMarkup('shell');
  const islands = (doc.islands ?? []).map((name) => islandMarkup(name, doc.holdIslands));
  const nav =
    doc.router === false
      ? ''
      : renderHead(
          clientNavigationTags({
            surface: doc.surface ?? APP,
            buildId: BUILD,
            scriptUrl: script.url,
          }),
        );
  return (
    `<!doctype html><html lang="en"><head><title>${doc.title}</title>` +
    `<meta name="description" content="about ${doc.title}">${nav}${doc.head ?? ''}` +
    (doc.scope === undefined ? '' : `<meta name="ultimate-scope" content="${doc.scope}">`) +
    '</head><body>' +
    shell(doc.path, kept.html) +
    `<main><h1>${doc.title}</h1>${LINKS} <a id="to-hash" href="#below">hash</a>` +
    ` <a id="to-reload" href="/b" data-x-reload>reload</a>${FORMS}${doc.body ?? ''}` +
    `${islands.map((i) => i.html).join('')}<p id="below">below</p></main>` +
    hydrateRuntime([kept.directive, ...islands.map((i) => i.directive)]) +
    '</body></html>'
  );
};

/** Every execution of every route, as `METHOD /path purpose` — the verdict of this whole file. */
export const ran: string[] = [];
export const count = (line: string): number => ran.filter((one) => one === line).length;

const watchers = new Set<() => void>();
const gates = new Map<string, { readonly opened: Promise<void>; readonly open: () => void }>();

/**
 * Resolves once a route has recorded `line` — the request REACHED the server. What a test waits
 * on instead of a sleep: a hover's prefetch leaves on a page timer, and a renderer that stalls
 * sends it late, after the step the sleep was meant to order it before.
 */
export async function recorded(line: string, timeoutMs = 15_000): Promise<void> {
  if (ran.includes(line)) return;
  let watch = (): void => undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const seen = new Promise<boolean>((resolve) => {
    watch = () => {
      if (ran.includes(line)) resolve(true);
    };
    timer = setTimeout(() => resolve(false), timeoutMs);
  });
  watchers.add(watch);
  const arrived = await seen;
  watchers.delete(watch);
  clearTimeout(timer);
  if (!arrived) expect.unreachable(await missingRoute(line, ran, requests, read));
}

/**
 * The next execution recorded as `line` is answered only after the returned release is called:
 * the test, not the clock, decides what happens while that request is in flight.
 */
export function hold(line: string): () => void {
  let open = (): void => undefined;
  const opened = new Promise<void>((resolve) => {
    open = resolve;
  });
  gates.set(line, { opened, open });
  return open;
}

/** `hold` for the next REQUEST of `line`, one the navigation gate refuses before any route runs too. */
export const holdRequest = (line: string): (() => void) => hold(`request ${line}`);

const html = (body: string, status = 200, headers: Record<string, string> = {}): Response =>
  new Response(body, {
    status,
    headers: { 'content-type': 'text/html; charset=utf-8', ...headers },
  });

const nav = (patch: Partial<RouteNavigation> = {}): RouteNavigation => ({
  surface: APP,
  prefetch: false,
  ...patch,
});

type Handler = (request: Request, url: URL) => Response | Promise<Response>;

const route = (
  method: 'GET' | 'POST',
  path: string,
  handler: Handler,
  navigation?: RouteNavigation,
): Route => ({
  method,
  path,
  meta: { name: path, auth: 'public', ...(navigation === undefined ? {} : { navigation }) },
  handler: async (request) => {
    const line = `${method} ${path} ${purposeOf(request.raw.headers)}`;
    ran.push(line);
    for (const watch of [...watchers]) watch();
    const gate = gates.get(line);
    gates.delete(line);
    await gate?.opened;
    return handler(request.raw, request.url);
  },
});

const asset = (path: string, body: string, type: string, delayMs = 0): Route => ({
  method: 'GET',
  path,
  meta: { name: path, auth: 'public' },
  handler: async () => {
    if (delayMs > 0) await Bun.sleep(delayMs);
    return new Response(body, { headers: { 'content-type': type } });
  },
});

const page = (
  path: string,
  doc: (url: URL) => Doc,
  // `null`: not a page the router may swap in. (`undefined` would take this default.)
  navigation: RouteNavigation | null = nav(),
  answer: { status?: number; headers?: Record<string, string> } = {},
): Route =>
  route(
    'GET',
    path,
    (_request, url) => html(documentOf(doc(url)), answer.status, answer.headers),
    navigation ?? undefined,
  );

/** Mutable per-route counters a suite resets and reads; `eager` is what `/eager` renders now. */
export const state = { flaky: 0, paid: 0, eager: 0 };
const other = Bun.serve({
  port: 0,
  fetch(request): Response {
    // The page only: the browser also asks this origin for its favicon.
    if (new URL(request.url).pathname === '/paid') state.paid += 1;
    return html('<!doctype html><html lang="en"><title>Paid</title><h1>Paid</h1>');
  },
});
const OTHER = `http://127.0.0.1:${String(other.port)}`;

const routes: Route[] = [
  asset(script.url, script.code, 'text/javascript'),
  asset('/island.js', ISLAND, 'text/javascript'),
  asset('/head.js', 'window.__headRan = (window.__headRan || 0) + 1;', 'text/javascript'),
  asset('/a.css', 'h1 { word-spacing: 1px }', 'text/css'),
  // Held back, so a swap that did not wait for it would read the unstyled heading.
  asset('/b.css', 'h1 { letter-spacing: 3px }', 'text/css', 300),
  page('/a', () => ({
    title: 'A',
    path: '/a',
    islands: ['a'],
    head: '<link rel="stylesheet" href="/a.css"><script type="application/ld+json">{"name":"A"}</script>',
  })),
  page('/b', () => ({
    title: 'B',
    path: '/b',
    islands: ['b'],
    body: '<a id="to-held" href="/held">held</a>',
    head:
      '<link rel="stylesheet" href="/b.css"><script type="application/ld+json">{"name":"B"}</script>' +
      `<script src="/head.js" defer></script><script>${INLINE_HEAD}</script>`,
  })),
  page('/held', (url) => ({
    title: 'Held',
    path: '/held',
    islands: url.searchParams.has('pending') ? ['held', 'pending'] : ['held'],
    holdIslands: true,
    body: '<p>held page sibling</p>'.repeat(64),
  })),
  page(
    '/site',
    () => ({ title: 'Site', path: '/site', surface: 'web:site' }),
    nav({ surface: 'web:site' }),
  ),
  // Tall enough to scroll on its own: a reload drops anything a test set through the CSSOM.
  page('/tall', () => ({ title: 'Tall', path: '/tall', body: '<p>row</p>'.repeat(300) })),
  page('/missing', () => ({ title: 'Not found', path: '/missing' }), nav(), { status: 404 }),
  page(
    '/eager',
    () => ({ title: 'Eager', path: '/eager', body: `<p id="eager">${String(state.eager)}</p>` }),
    nav({ prefetch: true }),
  ),
  page('/eager-ns', () => ({ title: 'Eager NS', path: '/eager-ns' }), nav({ prefetch: true }), {
    headers: { 'cache-control': 'private, no-store' },
  }),
  route(
    'GET',
    '/flaky',
    () => {
      state.flaky += 1;
      return state.flaky === 1
        ? html('<!doctype html><html lang="en"><title>Broken</title>', 500)
        : html(documentOf({ title: 'Flaky', path: '/flaky' }));
    },
    nav({ prefetch: true }),
  ),
  route(
    'GET',
    '/slow',
    // Slower than the navigation that overtakes it: the test holds its answer (`hold`).
    () => html(documentOf({ title: 'Slow', path: '/slow' })),
    nav(),
  ),
  page('/search', (url) => ({
    title: `Search ${url.searchParams.get('q') ?? ''}`,
    path: '/search',
  })),
  page('/done', (url) => ({ title: `Done ${url.searchParams.get('name') ?? ''}`, path: '/done' })),
  // A page that must be a real document load — a recipient's open, a token consumed.
  page('/doc', () => ({ title: 'Doc', path: '/doc', router: false }), null),
  // On screen and with its router up long before it has finished loading: the test holds the image.
  page('/unfinished', () => ({
    title: 'Unfinished',
    path: '/unfinished',
    body: '<img src="/last.png" alt="">',
  })),
  route('GET', '/last.png', () => new Response(null, { status: 204 })),
  // Not pages at all: an evidence GET, a download, JSON.
  route(
    'GET',
    '/evidence',
    () => new Response('recorded', { headers: { 'content-type': 'text/plain' } }),
  ),
  route(
    'GET',
    '/download',
    () =>
      new Response('zip-bytes', {
        headers: {
          'content-type': 'application/zip',
          'content-disposition': 'attachment; filename="evidencia.zip"',
        },
      }),
  ),
  route('GET', '/data.json', () => Response.json({ ok: true })),
  route('POST', '/submit', async (request) => {
    const name = (await request.formData()).get('name');
    return redirect(`/done?name=${String(name)}`, 303);
  }),
  route(
    'POST',
    '/export',
    () =>
      new Response('zip-bytes', {
        headers: {
          'content-type': 'application/zip',
          'content-disposition': `attachment; filename*=UTF-8''constancia%20n%C2%BA7.zip`,
        },
      }),
  ),
  route('POST', '/pay', () => redirect(`${OTHER}/paid`, 303)),
  // Answered in place, for someone else: a sign-in that renders instead of redirecting.
  route('POST', '/switch', () =>
    html(documentOf({ title: 'Switched', path: '/switch', scope: 'member:2' })),
  ),
  // A page whose load wrote and then threw: the framework's own error page answers it.
  route(
    'GET',
    '/boom',
    () => {
      throw new TypeError('the load wrote, then failed');
    },
    nav(),
  ),
];

const pipeline = httpServer({
  routes,
  role: 'web',
  config: defineHttpConfig({
    dev: false,
    buildId: BUILD,
    rateLimit: { enabled: false },
    // ENFORCED, with the one inline script admitted by hash — as `x dev` and the container do.
    security: {
      csp: {
        extend: { 'script-src': [...HYDRATE_RUNTIME_BODIES, INLINE_HEAD].map(cspHashSource) },
        reportUri: null,
        reportOnly: false,
      },
    },
  }),
});
/** Every REQUEST the browser sent a page route, as `METHOD /path purpose` — a refused one too. */
export const requests: string[] = [];
const server = Bun.serve({
  port: 0,
  fetch: async (request) => {
    const url = new URL(request.url);
    if (!url.pathname.startsWith('/_x/') && !/\.(js|css)$/.test(url.pathname)) {
      const line = `${request.method} ${url.pathname} ${purposeOf(request.headers)}`;
      requests.push(line);
      const gate = gates.get(`request ${line}`);
      gates.delete(`request ${line}`);
      await gate?.opened;
    }
    return pipeline.fetch(request);
  },
});
server.unref();
other.unref();
export const base = `http://localhost:${String(server.port)}`;

const chrome = await findChrome(process.env);
const required = process.env['E2E_BROWSER_REQUIRED'] === '1';
/** `describe.skipIf(noBrowser)`: skipped with no Chrome, refused under `E2E_BROWSER_REQUIRED=1`. */
export const noBrowser = chrome === undefined && !required;
export const TIMEOUT_MS = 45_000;

let browser: E2eBrowser | undefined;
let tab: E2eTab;

/** The open browser, for a suite that needs a second tab or the offline switch. */
export const session = (): E2eBrowser | undefined => browser;
/** The suite's tab. */
export const currentTab = (): E2eTab => tab;

/** The key every `client-navigation-*` suite leases the one browser of this process under. */
const LEASE = 'cli:client-navigation';

/**
 * ONE browser for every suite of this file's family, each suite its own tab — a cold Chrome per
 * suite was four more launches on the loaded coverage shard. Leased (`leaseE2eBrowser`): the last
 * suite out closes it, or the run's end once the preload keeps it (Bun fires no `exit` under
 * `bun test` and runs one file to its end before the next, so "last" is known nowhere else).
 *
 * The open's deadline is the open's DESIGN (`E2E_BROWSER_OPEN_MS`): both starts and their reaps
 * and the session's setup, then this suite's own tab. The tab is closed with the suite, so a page
 * one suite left on this origin never hears the next suite's `BroadcastChannel`. A launch that
 * outlived its `beforeAll` is still released in `afterAll`, or it would keep the process alive.
 */
export function useBrowser(): void {
  let lease: E2eBrowserLease | undefined;
  let own: E2eTab | undefined;
  beforeAll(async () => {
    lease = leaseE2eBrowser(LEASE, () =>
      required ? openE2eBrowser() : openE2eBrowserIfAvailable(),
    );
    browser = await lease.opened;
    if (browser === undefined) expect.unreachable('a browser was found and then would not open');
    own = await browser.session.newTab();
    tab = own;
  }, E2E_BROWSER_OPEN_MS + E2E_TAB_OPEN_MS);
  afterAll(async () => {
    try {
      await own?.close();
    } finally {
      browser = undefined;
      await lease?.release();
    }
  }, E2E_BROWSER_OPEN_MS);
}

export const read = (expression: string): Promise<unknown> => tab.evaluate(expression);
/** Set on a document; a full load is the one thing that loses it. */
export const MARK = 'window.__kept = "same-document"';
export const sameDocument = (): Promise<unknown> => read('window.__kept === "same-document"');
export const click = (id: string): Promise<unknown> =>
  read(`document.getElementById('${id}').click()`);
export const hover = (id: string): Promise<unknown> =>
  read(
    `document.getElementById('${id}').dispatchEvent(new PointerEvent('pointerover', { bubbles: true }))`,
  );

/**
 * The answer to the router's fetch of `path` has fully ARRIVED in the page (its resource timing
 * entry exists) — as `recorded()` is for the request leaving, with no sleep standing in for it.
 */
export const landed = (path: string): Promise<void> =>
  tab.waitFor(
    `performance.getEntriesByType('resource').some((entry) => entry.initiatorType === 'fetch' && entry.name === '${base}${path}')`,
    `the answer for ${path} to land`,
  );

/** A fresh document at `path`, marked, with the router listening. */
export async function start(path: string, on: E2eTab = tab): Promise<void> {
  // A gate a failed test never reached holds nothing in the next one.
  gates.clear();
  await on.goto(`${base}${path}`);
  await on.waitFor('window.__xNavigation !== undefined', 'the router to start');
  await on.waitFor('document.querySelector("[data-x-mounted]") !== null', 'the islands to mount');
  await on.evaluate(MARK);
  ran.length = 0;
}
