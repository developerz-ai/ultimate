// What Chrome does with the host list as resolver rules, for the two ways out interception never
// sees: a WebSocket, and what a page asks to have loaded ahead of a click. `127.0.0.1` is the listed
// host and `localhost` the one behind it. Skips with no Chrome, refuses to under
// `E2E_BROWSER_REQUIRED=1`.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { LaunchedBrowser } from './cdp-launch';
import { findChrome, launchFoundChrome } from './cdp-launch';
import { LAUNCH_TEST_MS } from './cdp-launch-ready';

const chrome = await findChrome(process.env);
const required = process.env['E2E_BROWSER_REQUIRED'] === '1';
const CALL_MS = 20_000;

/** Both hosts asked for in both ways; the page ends its title when each socket has answered. */
const page = (port: number): string => {
  const both = (path: string) =>
    JSON.stringify([`http://127.0.0.1:${port}${path}`, `http://localhost:${port}${path}`]);
  return `<!doctype html><title></title>
<script type="speculationrules">{"prefetch":[{"source":"list","urls":${both('/ahead')}}]}</script>
<script>for (const host of ['127.0.0.1', 'localhost']) {
  const socket = new WebSocket('ws://' + host + ':${port}/socket');
  const say = (word) => () => { document.title += host + ' ' + word + ';' };
  socket.onopen = say('open'); socket.onerror = say('refused');
}</script>`;
};

describe.skipIf(chrome === undefined && !required)('a real Chrome, told its hosts', () => {
  let browser: LaunchedBrowser | undefined;
  let server: ReturnType<typeof Bun.serve> | undefined;
  const reached: string[] = [];

  beforeAll(async () => {
    server = Bun.serve({
      port: 0,
      fetch(request, self): Response | undefined {
        const { host, pathname } = new URL(request.url);
        reached.push(`${host.split(':')[0]}${pathname}`);
        if (self.upgrade(request, { data: undefined })) return undefined;
        return new Response(page(self.port ?? 0), { headers: { 'content-type': 'text/html' } });
      },
      websocket: { message: () => undefined },
    });
    browser = await launchFoundChrome(process.env, CALL_MS, { onlyHosts: ['127.0.0.1'] });
  }, LAUNCH_TEST_MS);

  afterAll(async () => {
    await browser?.close();
    server?.stop(true);
  }, LAUNCH_TEST_MS);

  test(
    'opens no socket to a host off the list, and loads nothing ahead from one',
    async () => {
      if (browser === undefined) expect.unreachable('Chrome never started');
      const { connection } = browser;
      const url = `http://127.0.0.1:${String(server?.port)}/`;
      const { targetId } = (await connection.send('Target.createTarget', { url })).result ?? {};
      const title = async (): Promise<string> => {
        const { result } = await connection.send('Target.getTargetInfo', { targetId });
        return String((result?.['targetInfo'] as { title?: unknown } | undefined)?.title);
      };
      const until = performance.now() + CALL_MS;
      const done = async (): Promise<boolean> =>
        reached.includes('127.0.0.1/ahead') && (await title()).split(';').length === 3;
      while (!(await done())) {
        if (performance.now() > until) expect.unreachable(`${await title()} ${reached.join()}`);
        // real-clock: the answer is Chrome's own, over its pipe.
        await Bun.sleep(10);
      }
      expect((await title()).split(';').sort()).toEqual([
        '',
        '127.0.0.1 open',
        'localhost refused',
      ]);
      expect(reached.filter((address) => address.startsWith('localhost'))).toEqual([]);
    },
    LAUNCH_TEST_MS,
  );
});
