// `session.requests()` and `session.sockets()` against what a server really got (#1952): a service
// worker, a shared worker and a dedicated worker each send, with two tabs open, and every request is
// one line. Chrome attaches the service worker once for the browser and once per open tab, so its
// requests were listed three times here. Then a tab closes while the worker is sending: nothing is
// lost on the way from one session to the next, and nothing is said twice.
//
//   bun test ./packages/testing/src/cdp-e2e-network-log.e2e.test.ts
//
// Skips with no browser on the machine, and refuses to where `E2E_BROWSER_REQUIRED=1` promised one.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { findChrome } from '@ultimat3/scraping/cdp';
import type { E2eBrowser } from './cdp-browser';
import { E2E_BROWSER_OPEN_MS, openE2eBrowser } from './cdp-browser';
import type { E2eTab } from './cdp-e2e-page';

const PAGE = `<!doctype html><html lang="en"><head><title>network log</title>
<link rel="icon" href="data:,"></head><body><main>network log</main></body></html>`;

/** What every worker here does when it is told to: one request after the other, then its answer. */
const SEND = `const send = async (paths) => {
  for (const path of paths) await fetch(path, { cache: 'no-store' });
  return 'sent';
};`;

const SCRIPTS: Readonly<Record<string, string>> = {
  '/service.js': `${SEND}
new WebSocket('ws://' + location.host + '/count/socket-service');
self.addEventListener('install', (event) => {
  self.skipWaiting();
  event.waitUntil(send(['/count/install-1', '/count/install-2', '/count/moved']));
});
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));
self.addEventListener('message', (event) => {
  event.waitUntil(send(event.data).then((sent) => event.ports[0].postMessage(sent)));
});`,
  '/shared.js': `${SEND}
new WebSocket('ws://' + location.host + '/count/socket-shared');
onconnect = (connected) => {
  const port = connected.ports[0];
  port.onmessage = (event) => send(event.data).then((sent) => port.postMessage(sent));
};`,
  '/dedicated.js': `${SEND}
onmessage = (event) => send(event.data).then((sent) => postMessage(sent));`,
};

/** Asks one of the page's workers to send, and answers once it has. */
const ASK = {
  service: (paths: readonly string[]) => `navigator.serviceWorker.ready.then((ready) =>
    new Promise((resolve) => {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = (event) => resolve(event.data);
      ready.active.postMessage(${JSON.stringify(paths)}, [port2]);
    }))`,
  shared: (paths: readonly string[]) => `new Promise((resolve) => {
    window.shared ??= new SharedWorker('/shared.js');
    window.shared.port.onmessage = (event) => resolve(event.data);
    window.shared.port.postMessage(${JSON.stringify(paths)});
  })`,
  dedicated: (paths: readonly string[]) => `new Promise((resolve) => {
    window.dedicated ??= new Worker('/dedicated.js');
    window.dedicated.onmessage = (event) => resolve(event.data);
    window.dedicated.postMessage(${JSON.stringify(paths)});
  })`,
};

const stream = Array.from({ length: 60 }, (_, index) => `/count/stream-${String(index)}`);
/** The server says when the stream is under way, and holds its later half until the tab is gone. */
const underWay = Promise.withResolvers<void>();
const tabGone = Promise.withResolvers<void>();

/** What reached the server under `/count/`, in the order it came. */
const arrived: string[] = [];

/** The server gets a socket as one request more, and tells it by its path. */
const isSocket = (path: string): boolean => path.startsWith('/count/socket-');

const answer = async (request: Request, upgrade: () => boolean): Promise<Response | undefined> => {
  const { pathname } = new URL(request.url);
  if (pathname.startsWith('/count/')) arrived.push(pathname);
  if (isSocket(pathname)) {
    return upgrade() ? undefined : new Response('no upgrade', { status: 400 });
  }
  if (pathname === '/count/moved') return Response.redirect('/count/landed', 302);
  // Back to itself twice, under one request id: three requests.
  if (pathname === '/count/again' && arrived.filter((path) => path === pathname).length < 3) {
    return Response.redirect(pathname, 302);
  }
  if (pathname === stream[10]) underWay.resolve();
  if (pathname === stream[40]) await tabGone.promise;
  const script = SCRIPTS[pathname];
  return script === undefined
    ? new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8' } })
    : new Response(script, { headers: { 'content-type': 'text/javascript' } });
};

/** How often each path is in the list, so two lists are compared whatever their order. */
const tally = (paths: readonly string[]): Record<string, number> => {
  const counts: Record<string, number> = {};
  for (const path of [...paths].sort()) counts[path] = (counts[path] ?? 0) + 1;
  return counts;
};

// Started in `beforeAll`, so a machine that skips the suite never opens a port it cannot close.
let server: ReturnType<typeof Bun.serve> | undefined;
// `localhost`: a secure context, so the page may register a worker over plain http.
const origin = (): string => `http://localhost:${String(server?.port)}`;

const noBrowser =
  (await findChrome(process.env)) === undefined && process.env['E2E_BROWSER_REQUIRED'] !== '1';

describe.skipIf(noBrowser)('the network log in a real browser', () => {
  let browser: E2eBrowser | undefined;
  let first: E2eTab | undefined;
  let second: E2eTab | undefined;

  /** Two tabs of one origin, its service worker in charge of both, a dedicated worker in the second. */
  const openTabs = async ({ session, page }: E2eBrowser): Promise<void> => {
    first = page;
    await first.goto(`${origin()}/`);
    await first.evaluate(
      `navigator.serviceWorker.register('/service.js').then(() => navigator.serviceWorker.ready).then(() => 'ready')`,
    );
    second = await session.newTab();
    await second.goto(`${origin()}/`);
    // A dedicated worker is attached unpaused: only once one of its requests is in the log is the
    // next one sure to be. This path is not counted.
    for (const deadline = performance.now() + 10_000; ; ) {
      await second.evaluate(ASK.dedicated(['/warm']));
      if (session.requests().includes(`GET ${origin()}/warm`)) break;
      if (performance.now() > deadline) expect.unreachable('the dedicated worker is not logged');
    }
  };

  beforeAll(async () => {
    server = Bun.serve({
      port: 0,
      hostname: '127.0.0.1',
      fetch: (request, running) =>
        answer(request, () => running.upgrade(request, { data: undefined })),
      websocket: { message: () => undefined },
    });
    browser = await openE2eBrowser();
    await openTabs(browser);
  }, E2E_BROWSER_OPEN_MS * 2);

  afterAll(async () => {
    // A test that failed before its tab closed would leave the held request holding the server.
    tabGone.resolve();
    try {
      await browser?.close();
    } finally {
      server?.stop(true);
    }
  }, E2E_BROWSER_OPEN_MS);

  const opened = (): E2eBrowser => browser ?? expect.unreachable('no browser');

  /** The `/count/` paths of one of the two logs. */
  const counted = (urls: readonly string[]): string[] =>
    urls
      .filter((url) => url.includes(`localhost:${String(server?.port)}/count/`))
      .map((url) => new URL(url).pathname);
  const requested = (): string[] =>
    counted(
      opened()
        .session.requests()
        .map((line) => line.split(' ')[1] ?? ''),
    );

  /** Until the log names `path`: an event is on its own way, not the page's answer's. */
  const names = async (path: string): Promise<void> => {
    const deadline = performance.now() + 10_000;
    while (!requested().includes(path)) {
      if (performance.now() > deadline) expect.unreachable(`${path} never reached the log`);
      await new Promise((resolve) => setImmediate(resolve));
    }
  };

  test(
    'with two tabs open, each worker’s request is one line, as the server counts them',
    async () => {
      const tab = second ?? expect.unreachable('the second tab is not open');
      await tab.evaluate(ASK.service(['/count/service-1', '/count/service-2']));
      await tab.evaluate(ASK.shared(['/count/shared-1', '/count/shared-2']));
      await tab.evaluate(ASK.dedicated(['/count/dedicated-1', '/count/dedicated-2']));
      // The same address again is another request, for the server and for the log.
      await tab.evaluate(ASK.service(['/count/service-1', '/count/again', '/count/service-last']));
      await names('/count/service-last');

      expect(tally(requested())).toEqual(tally(arrived.filter((path) => !isSocket(path))));
      expect(tally(counted(opened().session.sockets()))).toEqual(tally(arrived.filter(isSocket)));
      expect(tally(arrived)).toEqual({
        '/count/again': 3,
        '/count/dedicated-1': 1,
        '/count/dedicated-2': 1,
        '/count/install-1': 1,
        '/count/install-2': 1,
        '/count/landed': 1,
        '/count/moved': 1,
        '/count/service-1': 2,
        '/count/service-2': 1,
        '/count/service-last': 1,
        '/count/shared-1': 1,
        '/count/shared-2': 1,
        '/count/socket-service': 1,
        '/count/socket-shared': 1,
      });
    },
    E2E_BROWSER_OPEN_MS,
  );

  test(
    'a tab that closes while the worker is sending costs no line, and adds none',
    async () => {
      const closing = first ?? expect.unreachable('the first tab is not open');
      const staying = second ?? expect.unreachable('the second tab is not open');
      const sent = staying.evaluate(ASK.service(stream));
      await underWay.promise;
      await closing.close();
      tabGone.resolve();
      expect(await sent).toBe('sent');
      await names(stream.at(-1) ?? '');

      const streamed = (paths: readonly string[]) => paths.filter((path) => stream.includes(path));
      expect(streamed(arrived)).toEqual(stream);
      // In order too: every session reports in order, and the first report of each is the line.
      expect(streamed(requested())).toEqual(stream);
    },
    E2E_BROWSER_OPEN_MS,
  );
});
