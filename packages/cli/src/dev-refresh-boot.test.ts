// The refresh wired into the real boot (`startDev({ refreshTabs: true })`): every page names the
// generation it was rendered from, a save moves it once the new code is served, and a tab on the
// stream is told so. No browser: `dev-refresh.e2e.test.ts` drives one.

import { afterAll, beforeAll, expect, spyOn, test } from 'bun:test';
// why: Bun writes no file synchronously, and two saves have to be one event for the watcher.
import { writeFileSync } from 'node:fs';
// why: Bun has no recursive remove, only a per-file delete.
import { rm } from 'node:fs/promises';
// why: Bun exposes no path-join primitive; Bun.write takes a joined path.
import { join } from 'node:path';
import { resetLifecycle } from '@ultimat3/core';
import { allowHost } from '@ultimat3/testing';
import type { DevServer } from './cmd-dev';
import { startDev } from './cmd-dev';
import { DEV_FIXTURE_FILES, resetRegistries } from './cmd-dev-fixture';
import type { RefreshOutcome } from './dev-refresh';
import { REFRESH_EVENTS_PATH, REFRESH_SCRIPT_PATH } from './dev-refresh-script';
import { errorPageSource } from './error-pages';
import { processRoot } from './process-root-fixture';
import * as roles from './role-start';

const ROOT = processRoot(join(import.meta.dir, '..', '.dev-refresh-boot-fixture'));
const PAGE = 'apps/web/app/hello/page.tsx';
const PAGE_TEST = 'apps/web/app/hello/page.test.ts';
const BOOT_TIMEOUT_MS = 60_000;

/** One document for every visitor, kept by the `isr` store. */
const KEPT = `import { defineRoute } from '@ultimat3/render';
export const config = defineRoute({
  render: 'isr', hydrate: 'never', offline: 'runtime', revalidate: { ttl: 3600 }, budget: { js: '0kb' },
  meta: () => ({ title: 'Kept', description: 'A page answered from the store' }),
});
export function Page() {
  return <p>kept</p>;
}
`;
const OWN_404 = '<!doctype html><title>ours</title><h1>Gone fishing</h1>';

let server: DevServer;
/** What a tab left open over a restart is answered while the last roles still start. */
let early: { readonly status: number; readonly refused: string };
/** Rebound by each save, which waits for the reload the watcher makes of it. */
let landed: (outcome: RefreshOutcome, file: string) => void = () => undefined;

const save = async (file: string, contents: string): Promise<RefreshOutcome> => {
  const reload = Promise.withResolvers<RefreshOutcome>();
  landed = reload.resolve;
  await Bun.write(join(ROOT, file), contents);
  return reload.promise;
};

const page = async (path: string): Promise<{ readonly text: string; readonly from: string }> => {
  const text = await (await fetch(server.url + path, { headers: { accept: 'text/html' } })).text();
  const tag = new RegExp(`<script defer src="${REFRESH_SCRIPT_PATH}" data-generation="([^"]+)">`);
  return { text, from: tag.exec(text)?.[1] ?? '' };
};

beforeAll(async () => {
  await rm(ROOT, { recursive: true, force: true });
  for (const [path, contents] of Object.entries(DEV_FIXTURE_FILES)) {
    await Bun.write(join(ROOT, path), contents);
  }
  await Bun.write(join(ROOT, 'apps/web/site/kept/page.tsx'), KEPT);
  await Bun.write(join(ROOT, errorPageSource(404)), OWN_404);
  resetRegistries();
  const start = roles.startRoles;
  const held = spyOn(roles, 'startRoles').mockImplementation(async (options) => {
    const running = await start(options);
    // The listener stands and `startDev` knows its url, but has not been given the roles yet.
    const url = running.url ?? expect.unreachable('no web role');
    allowHost(new URL(url).host);
    const stream = await fetch(url + REFRESH_EVENTS_PATH);
    await stream.body?.cancel();
    const lan = new Request(`http://192.168.1.20:3000${REFRESH_EVENTS_PATH}`);
    const refused = (await running.server?.fetch(lan))?.text() ?? '';
    early = { status: stream.status, refused: (await refused).replace(url, '<url>') };
    return running;
  });
  try {
    server = await startDev({
      root: ROOT,
      port: 0,
      env: {},
      roles: ['web'],
      refreshTabs: true,
      onReload: (file, _ms, tabs) => landed(tabs, file),
    });
  } finally {
    held.mockRestore();
  }
  allowHost(new URL(server.url).host);
}, BOOT_TIMEOUT_MS);

afterAll(async () => {
  try {
    await server?.stop();
    await rm(ROOT, { recursive: true, force: true });
  } finally {
    resetRegistries();
    resetLifecycle();
  }
}, BOOT_TIMEOUT_MS);

test('a tab that asks while the roles still start is answered, by the address that stands', () => {
  expect(early.status).toBe(200);
  expect(early.refused).toContain('X_DEV_HOST_REFUSED');
  expect(early.refused).toContain('<url>/_x');
});

test('every page of this machine can refresh itself, and none served over another address', async () => {
  // The app's own 404 too: a tab whose page a save took away comes back with the repair.
  const paths = ['/hello', '/news', '/kept', '/no-such-page'];
  const over = async (origin: string, path: string): Promise<string> => {
    const asked = new Request(origin + path, { headers: { accept: 'text/html' } });
    const answer = await server.running.server?.fetch(asked);
    return (await answer?.text()) ?? expect.unreachable('no web role');
  };
  for (const path of paths) {
    // The phone first: what it is answered is not what the store keeps for this machine.
    const phone = await over('http://192.168.1.20:3000', path);
    expect([path, phone.includes(REFRESH_SCRIPT_PATH)]).toEqual([path, false]);
    const here = await over('http://localhost:3000', path);
    expect([path, here.includes(REFRESH_SCRIPT_PATH)]).toEqual([path, true]);
  }
  const own = await over('http://localhost:3000', '/no-such-page');
  expect(own.replace(/<script defer.*?<\/script>/, '')).toBe(OWN_404);
});

test('a page of each surface names the generation, and the script it names is served', async () => {
  const [app, site] = await Promise.all([page('/hello'), page('/news')]);
  expect(app.from).not.toBe('');
  expect(site.from).toBe(app.from);
  const script = await fetch(server.url + REFRESH_SCRIPT_PATH);
  expect(script.headers.get('content-type')).toContain('text/javascript');
  expect(await script.text()).toContain('new EventSource');
});

test(
  'a tab is told of a save once the new code is served, and not of a test or a broken file',
  async () => {
    const before = (await page('/hello')).from;
    const stream = (await fetch(server.url + REFRESH_EVENTS_PATH)).body?.getReader();
    const decoder = new TextDecoder();
    let kept = '';
    /** The next `page` event's data line, whatever chunks it came in and however many beats before. */
    const heard = async (): Promise<string> => {
      for (;;) {
        const end = kept.indexOf('\n\n');
        if (end >= 0) {
          const [event, data = ''] = kept.slice(0, end).split('\n');
          kept = kept.slice(end + 2);
          if (event === 'event: page') return data;
          continue;
        }
        const read = await stream?.read();
        if (read === undefined || read.done) return expect.unreachable('the stream ended');
        kept += decoder.decode(read.value, { stream: true });
      }
    };
    const said = (generation: string, ready: boolean): string =>
      `data: {"generation":"${generation}","ready":${String(ready)}}`;
    expect(await heard()).toBe(said(before, true));

    // Each save takes the verdict back, and its build gives one again: here of the same page.
    const quiet = await save(PAGE_TEST, '// nothing a page shows\n');
    expect(quiet).toEqual({ tabs: 0, waitsFor: [] });
    expect((await page('/hello')).from).toBe(before);
    expect([await heard(), await heard()]).toEqual([said(before, false), said(before, true)]);

    const source = DEV_FIXTURE_FILES[PAGE] ?? expect.unreachable('no page in the fixture');
    expect(await save(PAGE, source.replace('one', 'two'))).toEqual({ tabs: 1, waitsFor: [] });
    const after = await page('/hello');
    expect(after.text).toContain('generation two');
    expect(after.from).not.toBe(before);
    expect([await heard(), await heard()]).toEqual([said(before, false), said(after.from, true)]);

    // One rebuild for both, named for the test, which was saved last.
    const both = Promise.withResolvers<readonly [file: string, RefreshOutcome]>();
    landed = (outcome, file) => both.resolve([file, outcome]);
    writeFileSync(join(ROOT, PAGE), source.replace('one', 'three'));
    writeFileSync(join(ROOT, PAGE_TEST), '// still nothing\n');
    expect(await both.promise).toEqual([PAGE_TEST, { tabs: 1, waitsFor: [] }]);
    const shown = await page('/hello');
    expect(shown.text).toContain('generation three');
    expect([await heard(), await heard()]).toEqual([
      said(after.from, false),
      said(shown.from, true),
    ]);

    // An island that does not bundle fails the whole build: the page stays, and the tab is told at
    // the save and again at the failure.
    const island = 'apps/web/app/hello/late.island.tsx';
    await Bun.write(join(ROOT, island), 'export function mount( {\n');
    expect([await heard(), await heard()]).toEqual([
      said(shown.from, false),
      said(shown.from, false),
    ]);
    const repaired = await save(island, 'export function mount(): void {}\n');
    expect(repaired).toEqual({ tabs: 1, waitsFor: [] });
    const green = (await page('/hello')).from;
    expect(await heard()).toBe(said(green, true));

    const broken = await save(PAGE, `${source}\nconst x = ;\n`);
    expect(broken.tabs).toBe(1);
    expect(broken.waitsFor).not.toEqual([]);
    const red = (await page('/hello')).from;
    expect([await heard(), await heard()]).toEqual([said(green, false), said(red, false)]);
    await stream?.cancel();
  },
  BOOT_TIMEOUT_MS,
);
