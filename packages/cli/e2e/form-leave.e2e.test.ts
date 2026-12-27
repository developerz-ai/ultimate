// A form that lands on another origin, in a real Chrome with scripts off and production's policy:
// the browser enforces `form-action 'self'` on the redirect that answers a post, so the claim is not
// what the server said but that the person ARRIVES, that the action ran once, and that neither the
// back button nor a reload sends the form again.
//
//   bun test ./packages/cli/e2e/form-leave.e2e.test.ts
import { afterAll, afterEach, beforeEach, describe, expect, test } from 'bun:test';
import type { Route } from '@ultimat3/http';
import { defineHttpConfig, httpServer, redirect } from '@ultimat3/http';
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

let ran = 0;
const route = (method: 'GET' | 'POST', path: string, handler: Route['handler']): Route => ({
  method,
  path,
  meta: { name: path, auth: 'public' },
  handler,
});
const FORM =
  '<h1 id="form">Form</h1><form method="post" action="/api/go"><button>Go</button></form>';
const pipeline = httpServer({
  role: 'web',
  // Production's: in development the policy only reports.
  config: defineHttpConfig({ dev: false, rateLimit: { scope: 'process' } }),
  routes: [
    route('GET', '/form', (_request, ctx) =>
      html(FORM, ctx.url.hostname === 'localhost' ? { 'set-cookie': 'theme=dark' } : {}),
    ),
    route('POST', '/api/go', () => {
      ran += 1;
      return redirect(TARGET, 303);
    }),
  ],
});
/** The status each post was answered with: which of the two ways this browser was led on. */
const answers: number[] = [];
const site = Bun.serve({
  port: 0,
  fetch: async (request) => {
    const answer = await pipeline.fetch(request);
    if (request.method === 'POST') answers.push(answer.status);
    return answer;
  },
});
const KNOWN = `http://localhost:${String(site.port)}`;
/** A host of its own, so no cookie of this browser's is ever sent to it. */
const STRANGE = `http://strange.localhost:${String(site.port)}`;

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
  const open = async (origin: string): Promise<void> => {
    const { connection, sessionId } = tabPortOf(tab, 'a visit');
    // No `goto`: it waits on a page `load` listener, and with scripting off none runs.
    await connection.send('Page.navigate', { url: `${origin}/form` }, sessionId);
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

  /** A real press of the button. Not `pointerClick`: it waits for a frame's callback, a script's. */
  const press = async (): Promise<void> => {
    const at = (await tab.evaluate(
      '(() => { const b = document.querySelector("form button").getBoundingClientRect(); return { x: b.left + b.width / 2, y: b.top + b.height / 2 }; })()',
    )) as { readonly x: number; readonly y: number };
    const { connection, sessionId } = tabPortOf(tab, 'a press');
    for (const type of ['mousePressed', 'mouseReleased']) {
      const event = { type, ...at, button: 'left', clickCount: 1 };
      await connection.send('Input.dispatchMouseEvent', event, sessionId);
    }
  };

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
