// One browser context per e2e FILE, in a REAL browser: a run of six files in path order under the
// e2e preload ALONE (no `@ultimat3/testing/preload`), each pair a leak the second file must not
// see — a cookie (a sign-in), the network left offline, a service worker and its Cache Storage.
// Since 32.1.0 runs files in path order, these leaked from one file into the next.
//
//   bun test ./packages/testing/src/e2e-file-isolation.e2e.test.ts
//
// Skips with no browser on the machine, and refuses to where `E2E_BROWSER_REQUIRED=1` promised one.

import { afterAll, describe, expect, test } from 'bun:test';
// why: a throwaway directory for the child run's files; Bun has no temp-dir or path-join primitive.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os'; // why: as above.
import { join } from 'node:path'; // why: as above.
import { findChrome } from '@ultimat3/scraping/cdp';
import { E2E_BROWSER_OPEN_MS } from './cdp-browser';

const noBrowser =
  (await findChrome(process.env)) === undefined && process.env['E2E_BROWSER_REQUIRED'] !== '1';

const SRC = import.meta.dir;
const dir = mkdtempSync(join(tmpdir(), 'x-e2e-isolation-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/**
 * The e2e preload, unchanged, over a served page instead of a spawned `x dev`: the app and its
 * locale are the only modules mocked, exactly as `e2e-preload.test.ts` mocks them.
 */
const PRELOAD = `
import { mock } from 'bun:test';
const PAGE = '<!doctype html><html lang="en"><head><title>Isolation</title></head><body><main><h1>Isolation</h1></main></body></html>';
const server = Bun.serve({
  port: 0,
  hostname: '127.0.0.1',
  fetch: (request) => new URL(request.url).pathname === '/sw.js'
    ? new Response("self.addEventListener('install', () => self.skipWaiting()); self.addEventListener('activate', (e) => e.waitUntil(clients.claim()));", { headers: { 'content-type': 'text/javascript' } })
    : new Response(PAGE, { headers: { 'content-type': 'text/html; charset=utf-8' } }),
});
const real = await import(${JSON.stringify(join(SRC, 'e2e-app.ts'))});
mock.module(${JSON.stringify(join(SRC, 'e2e-app.ts'))}, () => ({
  ...real,
  startE2eApp: async () => ({
    base: 'http://localhost:' + String(server.port),
    stateDir: '',
    log: () => '',
    stop: async () => { server.stop(true); },
    restart: async () => undefined,
  }),
}));
mock.module(${JSON.stringify(join(SRC, 'e2e-locale.ts'))}, () => ({ e2eDefaultLocale: async () => undefined }));
process.env.ULTIMATE_E2E_ROOT = ${JSON.stringify(dir)};
await import(${JSON.stringify(join(SRC, 'e2e-preload.ts'))});
`;

const file = (body: string): string => `
import { expect } from 'bun:test';
import { e2eTest } from ${JSON.stringify(join(SRC, 'test-types.ts'))};
${body}
`;

/** Each pair: the first file leaves state behind, the second reads none of it. */
const FILES: Record<string, string> = {
  'a1-cookie.test.ts': file(`e2eTest('a1 signs in and never signs out', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => { document.cookie = 'leak=1; path=/'; });
  expect(await page.evaluate(() => document.cookie)).toContain('leak=1');
});`),
  'a2-cookie.test.ts': file(`e2eTest('a2 sees no cookie of a1', async ({ page }) => {
  await page.goto('/');
  expect(await page.evaluate(() => document.cookie)).not.toContain('leak=');
});`),
  'b1-offline.test.ts':
    file(`e2eTest('b1 goes offline and never comes back', async ({ page, offline }) => {
  await page.goto('/');
  await offline();
});`),
  // Read in the file's `beforeAll` too, through a tab of its own: before any per-test reset runs,
  // so only the file switch can have put the network back.
  'b2-offline.test.ts': file(`import { beforeAll } from 'bun:test';
import { e2eBaseUrl, e2eBrowser } from ${JSON.stringify(join(SRC, 'e2e-browser-handle.ts'))};
let setupOnline;
beforeAll(async () => {
  const tab = await e2eBrowser().session.newTab();
  await tab.goto(e2eBaseUrl() + '/');
  setupOnline = await tab.evaluate('fetch("/").then((r) => r.status === 200 && navigator.onLine)');
  await tab.close();
}, 60_000);
e2eTest('b2 is online, in its setup and its test', async ({ page }) => {
  expect(setupOnline).toBe(true);
  await page.goto('/');
  expect(await page.evaluate(() => navigator.onLine)).toBe(true);
  expect(await page.evaluate(() => fetch('/').then((r) => r.status))).toBe(200);
});`),
  'c1-sw.test.ts': file(`e2eTest('c1 installs a service worker and a cache', async ({ page }) => {
  await page.goto('/');
  await page.evaluate(() => navigator.serviceWorker.register('/sw.js').then(() => navigator.serviceWorker.ready).then(() => caches.open('c1')).then(() => true));
  expect(await page.evaluate(() => caches.keys().then((keys) => keys.length))).toBe(1);
});`),
  'c2-sw.test.ts': file(`e2eTest('c2 inherits no worker and no cache', async ({ page }) => {
  await page.goto('/');
  expect(await page.evaluate(() => navigator.serviceWorker.getRegistrations().then((r) => r.length))).toBe(0);
  expect(await page.evaluate(() => caches.keys().then((keys) => keys.length))).toBe(0);
});`),
};

describe.skipIf(noBrowser)('one browser context per e2e file', () => {
  test(
    'nothing one file leaves in the browser reaches the next, under the e2e preload alone',
    async () => {
      await Bun.write(join(dir, 'preload.ts'), PRELOAD);
      const names = Object.keys(FILES).sort();
      for (const name of names) await Bun.write(join(dir, name), FILES[name] ?? '');
      // In the temp directory, so no bunfig preload rides along: the e2e preload is the only one.
      const child = Bun.spawn(
        [
          process.execPath,
          'test',
          '--preload',
          join(dir, 'preload.ts'),
          ...names.map((name) => join(dir, name)),
        ],
        {
          cwd: dir,
          env: { ...process.env, ULTIMATE_E2E_ROOT: '' },
          stdout: 'pipe',
          stderr: 'pipe',
        },
      );
      const [stdout, stderr, code] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      const output = `${stdout}\n${stderr}`;
      const failed = output.split('\n').filter((line) => line.startsWith('(fail)'));
      expect({ failed, code }).toEqual({ failed: [], code: 0 });
      expect(output).toContain(' 6 pass');
    },
    E2E_BROWSER_OPEN_MS * 2,
  );
});
