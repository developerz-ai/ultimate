// The two claims this package's offline half rests on, put to a real Chrome: that a page read
// offline answers what the browser answers (`html-pages-fixture.ts`, the tables `html-query.test.ts`
// and `html-a11y.test.ts` hold the offline reads to), and which requests are a top-level document
// (`cdp-arm.ts`), the ones robots.txt is asked about. And one no offline page has: a tab a site
// opened that alerts as it loads (`cdp-site-tabs.ts`), and a frame that asks for what the run tells its
// own site (`cdp-dialog-frames.ts`). Skips with no Chrome, refuses to under
// `E2E_BROWSER_REQUIRED=1`.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { systemClock } from '@ultimat3/core/adapter';
import { axNodesFor } from './cdp-a11y';
import { armBrowser } from './cdp-arm';
import { dialogAnswerer } from './cdp-dialogs';
import type { LaunchedBrowser } from './cdp-launch';
import { findChrome, launchFoundChrome } from './cdp-launch';
import { LAUNCH_TEST_MS } from './cdp-launch-ready';
import type { CdpBrowserLike, CdpBrowserSessionLike, CompleteCdpPage } from './cdp-port';
import { parseSnapshots, snapshotExpression } from './cdp-snapshot';
import { resolveDialogAnswers } from './dialogs';
import { HTML_NAME_CASES, HTML_PAGE_CASES } from './html-pages-fixture';
import { boundedRing } from './rings';

const chrome = await findChrome(process.env);
const required = process.env['E2E_BROWSER_REQUIRED'] === '1';
/** One CDP call's deadline, and one page load's. */
const CALL_MS = 20_000;
const TEST_MS = 60_000;

/** Every way out of a page, and beside them the requests a page makes for itself. */
const HOME = `<!doctype html><a id="in" href="/private/list">in</a>
<a id="hop" href="/hop">hop</a><a id="pop" target="_blank" href="/private/popup">pop</a>
<form method="post" action="/private/form"><button id="send">send</button></form>
<iframe src="/private/frame"></iframe><img src="/private/pixel.png">
<object data="/private/object" type="text/html"></object>
<script>fetch('/private/api')</script>`;

/** What the tab that alerts asks for once its alert is answered. */
const wentOn: string[] = [];

/** What each frame that asked was told, by its host. */
const heard: string[] = [];
const htmlOf = (body: string): Response =>
  new Response(body, { headers: { 'content-type': 'text/html; charset=utf-8' } });

const answer = (request: Request): Response => {
  const { hostname, pathname, port } = new URL(request.url);
  if (pathname === '/went-on') wentOn.push(pathname);
  if (pathname.startsWith('/heard/')) heard.push(`${hostname} ${pathname.slice(7)}`);
  if (pathname === '/ask') return htmlOf('<script>fetch("/heard/" + prompt("code?"))</script>');
  // One frame at a time: a second prompt cancels the first, and takes the answer meant for it.
  if (pathname.startsWith('/asks/')) {
    return htmlOf(`<iframe src="http://${pathname.slice(6)}:${port}/ask"></iframe>`);
  }
  if (pathname === '/hop') return Response.redirect('/hop/2', 302);
  if (pathname === '/hop/2') return Response.redirect('/private/landed', 302);
  if (pathname === '/shout') {
    return htmlOf('<script>alert("from the tab"); fetch("/went-on")</script>');
  }
  const [, table, index] = pathname.split('/');
  const rows = table === 'case' ? HTML_PAGE_CASES : table === 'name' ? HTML_NAME_CASES : [];
  const html =
    rows[Number(index)]?.html ?? (pathname === '/' ? HOME : `<!doctype html><p>${pathname}</p>`);
  return htmlOf(html);
};

describe.skipIf(chrome === undefined && !required)('in a real Chrome', () => {
  let browser: LaunchedBrowser | undefined;
  let tab = '';
  const documents: string[] = [];
  const dialogs: string[] = [];
  // Started in `beforeAll`: this body runs for a skipped suite too, and its `afterAll` does not.
  let server: ReturnType<typeof Bun.serve> | undefined;
  let origin = '';

  const call = async (method: string, params?: Record<string, unknown>, session?: string) => {
    if (browser === undefined) expect.unreachable('Chrome never started');
    return (await browser.connection.send(method, params, session)).result ?? {};
  };

  beforeAll(async () => {
    server = Bun.serve({ port: 0, fetch: answer });
    origin = `http://127.0.0.1:${String(server.port)}`;
    browser = await launchFoundChrome(process.env, CALL_MS);
    const { connection } = browser;
    // `browser.target().createCDPSession()`: the browser's own session, as puppeteer hands it out.
    const session: CdpBrowserSessionLike = {
      send: (method, params) => call(method, params),
      on: (event, handler) =>
        connection.on(event, (payload, from) => {
          if (from === undefined) handler(payload);
        }),
      detach: () => Promise.resolve(),
    };
    await armBrowser(
      {
        browser: {
          target: () => ({ createCDPSession: () => Promise.resolve(session) }),
        } as unknown as CdpBrowserLike,
        rules: { allowHosts: ['127.0.0.1', 'localhost'] },
        clock: systemClock,
        onDocument: (url) => documents.push(url.replace(origin, '')),
      },
      boundedRing(),
      undefined,
      {
        answer: (type, message) => {
          dialogs.push(`${type}: ${message}`);
          return { answer: 'accept' };
        },
        tabs: { opened: () => undefined, closed: () => undefined },
      },
    );
    const { targetId } = await call('Target.createTarget', { url: 'about:blank' });
    tab = String((await call('Target.attachToTarget', { targetId, flatten: true }))['sessionId']);
    await call('Page.enable', {}, tab);
  }, LAUNCH_TEST_MS);

  afterAll(async () => {
    await browser?.close();
    server?.stop(true);
  }, LAUNCH_TEST_MS);

  /**
   * Done at the load of the page asked for. A load event names no page, and the one the last test
   * left behind may still be loading: its own is the first after the frame took that address.
   */
  const goto = async (path: string): Promise<void> => {
    const url = `${origin}${path}`;
    const loaded = Promise.withResolvers<boolean>();
    let at = '';
    const stops = [
      browser?.connection.on('Page.frameNavigated', ({ frame }, from) => {
        const { parentId, url: taken } = frame as { parentId?: string; url: string };
        if (from === tab && parentId === undefined) at = taken;
      }),
      browser?.connection.on('Page.loadEventFired', (_event, from) => {
        if (from === tab && at === url) loaded.resolve(true);
      }),
    ];
    // real-clock: the load is Chrome's own, over its pipe.
    const late = setTimeout(() => loaded.resolve(false), CALL_MS);
    // Not awaited: Chrome drops this reply when the navigation swaps the render process.
    call('Page.navigate', { url }, tab).catch(() => undefined);
    const arrived = await loaded.promise;
    clearTimeout(late);
    for (const stop of stops) stop?.();
    if (!arrived) expect.unreachable(`Chrome did not load ${path}`);
  };

  const evaluate = async (expression: string): Promise<unknown> => {
    const params = { expression, returnByValue: true, awaitPromise: true, userGesture: true };
    const { exceptionDetails, result } = await call('Runtime.evaluate', params, tab);
    if (exceptionDetails !== undefined) {
      expect.unreachable(`the page threw: ${JSON.stringify(exceptionDetails)}`);
    }
    return (result as { value?: unknown } | undefined)?.value;
  };

  /**
   * Every document asked about from the home page's own to `last`. The home page embeds a frame, an
   * object, an image and a fetch under `/private/`, so an exact list is also "none of those".
   */
  const walked = async (act: string, last: string): Promise<readonly string[]> => {
    documents.length = 0;
    await goto('/');
    await evaluate(act);
    await told(documents, last);
    return [...documents];
  };

  const told = async (lines: readonly string[], last: string): Promise<void> => {
    const until = performance.now() + CALL_MS;
    while (!lines.includes(last)) {
      if (performance.now() > until) expect.unreachable(`${last} never came: ${lines.join()}`);
      // real-clock: the answer is Chrome's own, over its pipe.
      await Bun.sleep(5);
    }
  };

  describe('a page read offline answers the same', () => {
    test.each(HTML_PAGE_CASES.map((row, index) => [row.rule, row, index] as const))(
      '%s',
      async (_rule, row, index) => {
        await goto(`/case/${String(index)}`);
        const found = parseSnapshots(await evaluate(snapshotExpression(row.selector)));
        expect(found).toMatchObject([...row.expected]);
        expect(found).toHaveLength(row.expected.length);
      },
      TEST_MS,
    );
  });

  describe('and an accessible name is the same', () => {
    test.each(HTML_NAME_CASES.map((row, index) => [row.rule, row, index] as const))(
      '%s',
      async (_rule, row, index) => {
        await goto(`/name/${String(index)}`);
        const session = {
          send: (method: string, params?: Record<string, unknown>) => call(method, params, tab),
          detach: () => Promise.resolve(),
        };
        const found = await axNodesFor(session, row.selector, 25);
        expect(found.map(({ name }) => name)).toEqual([...row.names]);
      },
      TEST_MS,
    );
  });

  test(
    'a tab that alerts as it loads is answered, and the page that opened it goes on',
    async () => {
      wentOn.length = 0;
      await goto('/');
      await evaluate("void window.open('/shout')");
      await told(dialogs, 'alert: from the tab');
      // Its own script goes on behind the alert, and so does the page it shares a renderer with.
      await told(wentOn, '/went-on');
      expect(await evaluate('1 + 1')).toBe(2);
    },
    TEST_MS,
  );

  // What `cdp-dialog-frames.ts` rests on is Chrome's: every session of a page is told of a dialog, with
  // the frame it is from, and one session is answered in order.
  test(
    'a prompt of the run`s own site is told its text, and one of a frame of another is told no',
    async () => {
      const { connection } = browser ?? expect.unreachable('Chrome never started');
      const hear = (event: string, session: string, handler: (payload: unknown) => void) =>
        connection.on(event, (payload, from) => {
          if (from === session) handler(payload);
        });
      const handle = (accept: boolean, promptText?: string) =>
        call('Page.handleJavaScriptDialog', { accept, promptText }, tab);
      // As puppeteer's page is: its dialogs off a session of its own, and no word of whose they are.
      const page = {
        url: () => `${origin}/asks/`,
        on: (_event: string, listener: (payload: unknown) => void) =>
          hear('Page.javascriptDialogOpening', tab, (payload) => {
            const { type, message } = payload as { type: string; message: string };
            listener({
              type,
              message,
              accept: (text?: string) => handle(true, text),
              dismiss: () => handle(false),
            });
          }),
        createCDPSession: async () => {
          const { targetInfo } = await call('Target.getTargetInfo', {}, tab);
          const { targetId } = targetInfo as { targetId: string };
          const own = await call('Target.attachToTarget', { targetId, flatten: true });
          const id = String(own['sessionId']);
          return {
            send: (method: string, params?: Record<string, unknown>) => call(method, params, id),
            on: (event: string, handler: (payload: unknown) => void) => hear(event, id, handler),
            detach: () => Promise.resolve(),
          };
        },
      } as unknown as CompleteCdpPage;
      const { arm, choose, ring } = dialogAnswerer(systemClock, 'test');
      await arm(page);
      choose(resolveDialogAnswers({ prompt: { accept: 'Ada' } }), page.url);
      await goto('/asks/127.0.0.1');
      await told(heard, '127.0.0.1 Ada');
      await goto('/asks/localhost');
      await told(heard, 'localhost null');
      expect(ring.entries().map((each) => each.answer)).toEqual(['accept', 'dismiss']);
    },
    TEST_MS,
  );

  describe('a top-level document', () => {
    test.each([
      ['a click', "document.querySelector('#in').click()", ['/private/list']],
      ['a script', "location.href = '/private/script'", ['/private/script']],
      ['a form', "document.querySelector('#send').click()", ['/private/form']],
      ['a popup', "document.querySelector('#pop').click()", ['/private/popup']],
      ['a popup by script', "void window.open('/private/opened')", ['/private/opened']],
      [
        'each hop of a redirect',
        "document.querySelector('#hop').click()",
        ['/hop', '/hop/2', '/private/landed'],
      ],
    ])(
      '%s',
      async (_what, act, expected) => {
        expect(await walked(act, expected.at(-1) ?? '')).toEqual(['/', ...expected]);
      },
      TEST_MS,
    );
  });
});
