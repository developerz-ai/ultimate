// A form that lands on another origin, in a real Chrome with scripts off and production's policy:
// the browser enforces `form-action 'self'` on the redirect that answers a post, so the claim is not
// what the server said but that the person ARRIVES, that the action ran once, and that neither the
// back button nor a reload sends the form again.
//
//   bun test ./packages/cli/e2e/form-leave.e2e.test.ts
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Route } from '@ultimat3/http';
import { defineHttpConfig, httpServer, redirect } from '@ultimat3/http';
import { defineCatalogs } from '@ultimat3/i18n';
import type { E2eTab } from '../../testing/src/cdp-e2e-page';
import { tabPortOf } from '../../testing/src/cdp-ports';
import { noBrowser, session, TIMEOUT_MS, useBrowser } from './client-navigation-fixture';

const html = (body: string, headers: Record<string, string> = {}): Response =>
  new Response(`<!doctype html><html lang="en"><title>t</title>${body}</html>`, {
    headers: { 'content-type': 'text/html; charset=utf-8', ...headers },
  });

/** The service a form leads to: what reached it, and a door a test may hold shut. */
const arrived: { query: string; referer: string | null }[] = [];
let door: Promise<void> | undefined;
let knocked = (): void => undefined;
const service = Bun.serve({
  hostname: '127.0.0.1',
  port: 0,
  // Longer than a held door: Bun ends an unanswered request after ten seconds.
  idleTimeout: 60,
  async fetch(request) {
    const url = new URL(request.url);
    if (url.pathname !== '/begin') return new Response(null, { status: 404 });
    knocked();
    await door;
    arrived.push({ query: url.search, referer: request.headers.get('referer') });
    return html('<h1 id="service">The service</h1>');
  },
});
const TARGET = `http://127.0.0.1:${String(service.port)}/begin?state=a%26b`;
const LONG_HOST = `${'a'.repeat(63)}.localhost:${String(service.port)}`;
const LONG_TARGET = `http://${LONG_HOST}/begin?state=a%26b`;
const NARROW_HOST = 'narrow.localhost';

let ran = 0;
const route = (method: 'GET' | 'POST', path: string, handler: Route['handler']): Route => ({
  method,
  path,
  meta: { name: path, auth: 'public' },
  handler,
});
const FORM =
  '<h1 id="form">Form</h1><form method="post" action="/api/go"><button>Go</button></form>';
// Prefix routing only serves languages declared by the app. Use the framework's own copy.
defineCatalogs({ default: 'en', locales: { en: {}, es: {} } });
const pipeline = httpServer({
  role: 'web',
  // Production's: in development the policy only reports.
  config: defineHttpConfig({ dev: false, rateLimit: { scope: 'process' } }),
  routes: [
    route('GET', '/form', (_request, ctx) =>
      html(FORM, ctx.url.hostname === 'localhost' ? { 'set-cookie': 'theme=dark' } : {}),
    ),
    route('POST', '/api/go', (_request, ctx) => {
      ran += 1;
      return redirect(ctx.url.hostname === NARROW_HOST ? LONG_TARGET : TARGET, 303);
    }),
  ],
});
/** The status each post was answered with: which of the two ways this browser was led on. */
const answers: number[] = [];
let narrowPost: { request: Request; headers: Headers } | undefined;
let freezeRefresh = false;
const site = Bun.serve({
  port: 0,
  fetch: async (request) => {
    const answer = await pipeline.fetch(request);
    if (request.method === 'POST') {
      answers.push(answer.status);
      if (new URL(request.url).hostname === NARROW_HOST) {
        narrowPost = { request, headers: answer.headers };
        // Chrome stops answering layout calls once the refresh is pending, even with no reply
        // from the destination. Freeze only the inspection pass, preserving its style and CSP.
        if (freezeRefresh) {
          return new HTMLRewriter()
            .on('meta[http-equiv="refresh"]', {
              element(meta) {
                meta.remove();
              },
            })
            .transform(answer);
        }
      }
    }
    return answer;
  },
});
const KNOWN = `http://localhost:${String(site.port)}`;
/** A host of its own, so no cookie of this browser's is ever sent to it. */
const STRANGE = `http://strange.localhost:${String(site.port)}`;
const NARROW = `http://${NARROW_HOST}:${String(site.port)}`;

afterAll(() => {
  void site.stop(true);
  void service.stop(true);
});

const AT_SERVICE = 'document.querySelector("#service") !== null';
const AT_FORM = 'document.querySelector("#form") !== null && document.readyState === "complete"';

describe.skipIf(noBrowser)('a form that lands on another origin, scripts off', () => {
  useBrowser();
  let tab: E2eTab;

  beforeEach(async () => {
    const browser = session();
    if (browser === undefined) expect.unreachable('no browser is open');
    ran = 0;
    answers.length = 0;
    arrived.length = 0;
    narrowPost = undefined;
    freezeRefresh = false;
    door = undefined;
    knocked = () => undefined;
    tab = await browser.session.newTab();
    await tab.scripting(false);
  }, TIMEOUT_MS);
  afterEach(async () => {
    await tab.scripting(true);
    await tab.close();
  }, TIMEOUT_MS);

  // Both ask the browser to go somewhere: a page asked to leave is often gone before it has answered.
  const open = async (origin: string, path = '/form'): Promise<void> => {
    const { connection, sessionId } = tabPortOf(tab, 'a visit');
    // No `goto`: it waits on a page `load` listener, and with scripting off none runs.
    await connection.send('Page.navigate', { url: `${origin}${path}` }, sessionId);
    await tab.waitFor(AT_FORM, 'the form');
  };
  const back = async (): Promise<void> => {
    const { connection, sessionId } = tabPortOf(tab, 'the back button');
    const { result } = await connection.send('Page.getNavigationHistory', {}, sessionId);
    const { currentIndex, entries } = result as {
      readonly currentIndex: number;
      readonly entries: readonly { readonly id: number }[];
    };
    const before = entries[currentIndex - 1] ?? expect.unreachable('there is no way back');
    await connection.send('Page.navigateToHistoryEntry', { entryId: before.id }, sessionId);
  };

  /** Real input. Not `pointerClick`: it waits for a frame's callback, a script's. */
  const press = async (selector = 'form button'): Promise<void> => {
    const { connection, sessionId } = tabPortOf(tab, 'a press');
    const documentReply = await connection.send('DOM.getDocument', { depth: 0 }, sessionId);
    const root = documentReply.result?.['root'];
    const rootId =
      typeof root === 'object' && root !== null && 'nodeId' in root ? root.nodeId : undefined;
    if (typeof rootId !== 'number' || !Number.isInteger(rootId) || rootId <= 0) {
      expect.unreachable('the browser did not return a DOM root');
    }
    const match = await connection.send(
      'DOM.querySelector',
      { nodeId: rootId, selector },
      sessionId,
    );
    const nodeId = match.result?.['nodeId'];
    if (typeof nodeId !== 'number' || !Number.isInteger(nodeId) || nodeId <= 0) {
      expect.unreachable(`no element matches ${selector}`);
    }

    // A wrapped inline link has several quads. Aim inside its first line, not between lines.
    const layout = await connection.send('DOM.getContentQuads', { nodeId }, sessionId);
    const quads = layout.result?.['quads'];
    const first: unknown = Array.isArray(quads) ? quads[0] : undefined;
    if (!Array.isArray(first) || first.length !== 8) {
      expect.unreachable(`no layout quad for ${selector}`);
    }
    let x = 0;
    let y = 0;
    for (const [index, value] of first.entries()) {
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        expect.unreachable(`invalid layout coordinate for ${selector}`);
      }
      if (index % 2 === 0) x += value / 4;
      else y += value / 4;
    }
    for (const type of ['mousePressed', 'mouseReleased']) {
      const event = { type, x, y, button: 'left', clickCount: 1 };
      await connection.send('Input.dispatchMouseEvent', event, sessionId);
    }
  };

  const submitNarrow = async (freeze: boolean): Promise<void> => {
    freezeRefresh = freeze;
    const { connection, sessionId } = tabPortOf(tab, 'the narrow viewport');
    if (tab.viewport === undefined) expect.unreachable('the tab cannot set the viewport');
    await tab.viewport({ width: 390, height: 844 });
    await connection.send('Network.enable', {}, sessionId);
    await connection.send(
      'Network.setExtraHTTPHeaders',
      { headers: { 'Accept-Language': 'en' } },
      sessionId,
    );
    await open(NARROW, '/es/form');
    expect(await tab.evaluate('location.pathname')).toBe('/es/form');
    await press();
    await tab.waitFor(
      freeze ? 'document.querySelector(".card a") !== null' : AT_SERVICE,
      freeze ? 'the leave document' : 'the automatic arrival',
    );
    const post = narrowPost ?? expect.unreachable('the narrow form did not post');
    expect(new URL(post.request.url).pathname).toBe('/api/go');
    expect(post.request.headers.get('accept-language')).toBe('en');
    expect(post.request.headers.get('cookie')).toBeNull();
    expect(post.request.headers.get('referer')).toBe(`${NARROW}/es/form`);
    expect(post.headers.get('content-security-policy')).toContain("form-action 'self'");
    expect(answers).toEqual([200]);
    expect(ran).toBe(1);
  };

  const atLongTarget = async (): Promise<void> => {
    await tab.waitFor(AT_SERVICE, 'the other service');
    expect(await tab.evaluate('location.href')).toBe(LONG_TARGET);
    expect(arrived).toEqual([{ query: '?state=a%26b', referer: null }]);
  };

  test(
    'wraps the long host in the heading and fallback link at 390 CSS px',
    async () => {
      await submitNarrow(true);
      // Element boxes alone miss overflowing glyphs in a block heading. Measure the text runs.
      const layout = await tab.evaluate(`(() => {
        const card = document.querySelector('.card').getBoundingClientRect();
        const text = (selector) => {
          const element = document.querySelector(selector);
          const range = document.createRange();
          range.selectNodeContents(element);
          const lines = [...range.getClientRects()];
          return {
            hasHost: element.textContent.includes(${JSON.stringify(LONG_HOST)}),
            wrapped: lines.length > 1,
            fits: lines.every(({left, right, top, bottom}) =>
              left >= card.left && right <= card.right && top >= card.top && bottom <= card.bottom),
          };
        };
        return {
          width: innerWidth,
          noScroll: document.documentElement.scrollWidth <= 390,
          heading: text('.card h1'),
          link: text('.card a'),
          href: document.querySelector('.card a').getAttribute('href'),
        };
      })()`);
      expect(layout).toEqual({
        width: 390,
        noScroll: true,
        heading: { hasHost: true, wrapped: true, fits: true },
        link: { hasHost: true, wrapped: true, fits: true },
        href: LONG_TARGET,
      });
      await press('.card a');
      await atLongTarget();
    },
    TIMEOUT_MS,
  );

  test(
    'the leave page uses the form language',
    async () => {
      await submitNarrow(true);
      expect(await tab.evaluate('document.documentElement.lang')).toBe('es');
      expect(await tab.evaluate('document.querySelector(".card h1").textContent')).toBe(
        `Seguimos en ${LONG_HOST}`,
      );
      expect(await tab.evaluate('document.querySelector(".card .lede").textContent')).toBe(
        'Sales de este sitio. Si no pasa nada, sigue el enlace.',
      );
      expect(await tab.evaluate('document.querySelector(".card a").textContent')).toBe(
        `Continuar en ${LONG_HOST}`,
      );
    },
    TIMEOUT_MS,
  );

  test(
    'the original refresh arrives automatically',
    async () => {
      await submitNarrow(false);
      await atLongTarget();
    },
    TIMEOUT_MS,
  );

  for (const [who, origin, status] of [
    ['a browser that has sent a cookie, where the target waits in one', KNOWN, 303],
    ['a browser that has sent none, where the page answers the post itself', STRANGE, 200],
  ] as const) {
    test(
      `${who}: the person arrives, and "back" is the form, sent once`,
      async () => {
        await open(origin);
        await press();
        await tab.waitFor(AT_SERVICE, 'the other service');
        expect(await tab.evaluate('location.href')).toBe(TARGET);
        expect(arrived).toEqual([{ query: '?state=a%26b', referer: null }]);

        await back();
        await tab.waitFor(AT_FORM, 'the form again');
        expect(await tab.evaluate('location.href')).toBe(`${origin}/form`);
        expect(answers).toEqual([status]);
        expect(ran).toBe(1);
        expect(arrived).toHaveLength(1);
      },
      TIMEOUT_MS,
    );
  }

  test(
    'a reload while the other service is slow leads on again and sends the form once',
    async () => {
      const reached = (): Promise<void> => {
        const { promise, resolve } = Promise.withResolvers<void>();
        knocked = resolve;
        return promise;
      };
      const held = Promise.withResolvers<void>();
      door = held.promise;
      await open(KNOWN);
      const first = reached();
      await press();
      await first;
      // Asked of the browser: the page answers no `evaluate` while another is on its way.
      const { connection, sessionId } = tabPortOf(tab, 'the tab, and its reload');
      const shown = JSON.stringify(
        await connection.send('Page.getNavigationHistory', {}, sessionId),
      );
      // Still ours, and it says where it leads, for the person who waits.
      expect(shown).toContain(`Going on to 127.0.0.1:${String(service.port)}`);
      const second = reached();
      await connection.send('Page.reload', {}, sessionId);
      await second;
      held.resolve();
      await tab.waitFor(AT_SERVICE, 'the other service');
      expect(ran).toBe(1);
    },
    TIMEOUT_MS,
  );
});
