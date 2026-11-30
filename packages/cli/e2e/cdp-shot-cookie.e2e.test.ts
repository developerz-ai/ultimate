// `x shot --cookie` against a real Chrome: a plain cookie and the prefixed ones a signed-in app
// sets (`__Host-`, `__Secure-`) reach the first request over plain http on localhost, which Chrome
// counts as a secure context. Skips with no Chrome, and refuses to skip under
// `E2E_BROWSER_REQUIRED=1`.
import { afterAll, describe, expect, test } from 'bun:test';
import type { SleepClock } from '@ultimat3/core';
import { findChrome } from '@ultimat3/scraping/cdp';
import { E2E_BROWSER_OPEN_MS } from '@ultimat3/testing';
import type { ShotSession } from '../src/browser-launcher-port';
import { cdpShotDriver } from '../src/cdp-shot-driver';
import { readCookieFlag, shotCookies } from '../src/shot-cookie';

const clock: SleepClock = {
  now: () => new Date(),
  monotonic: () => performance.now(),
  // real-clock: the shot driver's waits are on Chrome's time, another process's.
  sleep: (ms) => Bun.sleep(ms),
};

const chrome = await findChrome(process.env);
const SHOT_TIMEOUT_MS = 20_000;
const required = process.env['E2E_BROWSER_REQUIRED'] === '1';

describe.skipIf(chrome === undefined && !required)('x shot --cookie, in a real Chrome', () => {
  const sessions: ShotSession[] = [];
  const seen: string[] = [];
  const server = Bun.serve({
    port: 0,
    fetch: (request) => {
      seen.push(request.headers.get('cookie') ?? '');
      return new Response('<!doctype html><title>ok</title>', {
        headers: { 'content-type': 'text/html' },
      });
    },
  });

  afterAll(async () => {
    await Promise.all(sessions.map((session) => session.close()));
    server.stop(true);
  }, E2E_BROWSER_OPEN_MS);

  for (const host of ['localhost', '127.0.0.1']) {
    test(
      `a __Host- and a __Secure- cookie reach the first request on http://${host}`,
      async () => {
        if (chrome === undefined) expect.unreachable('E2E_BROWSER_REQUIRED=1 and no Chrome');
        const url = `http://${host}:${String(server.port)}/`;
        const pairs = readCookieFlag(
          '__Host-session=s1,__Secure-pref=p2,__host-mixed=m3,consent=granted',
        );
        const driver = cdpShotDriver({
          executablePath: chrome,
          viewport: { width: 320, height: 240 },
        });
        const session = await driver.open({
          name: 'x shot',
          rules: { allowHosts: [host] },
          clock,
          timeoutMs: SHOT_TIMEOUT_MS,
          cookies: shotCookies(pairs, url),
        });
        sessions.push(session);
        seen.length = 0;
        await session.page.goto(url);
        expect(seen[0]?.split('; ').sort()).toEqual([
          '__Host-session=s1',
          '__Secure-pref=p2',
          '__host-mixed=m3',
          'consent=granted',
        ]);
      },
      E2E_BROWSER_OPEN_MS + 4 * SHOT_TIMEOUT_MS,
    );
  }
});
