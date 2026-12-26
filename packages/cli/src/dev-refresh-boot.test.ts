// The refresh wired into the real boot (`startDev({ refreshTabs: true })`): every page names the
// generation it was rendered from, a save moves it once the new code is served, and a tab on the
// stream is told so. No browser: `dev-refresh.e2e.test.ts` drives one.

import { afterAll, beforeAll, expect, test } from 'bun:test';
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
import { processRoot } from './process-root-fixture';

const ROOT = processRoot(join(import.meta.dir, '..', '.dev-refresh-boot-fixture'));
const PAGE = 'apps/web/app/hello/page.tsx';
const BOOT_TIMEOUT_MS = 60_000;

let server: DevServer;
/** Rebound by each save, which waits for the reload the watcher makes of it. */
let landed: (outcome: RefreshOutcome) => void = () => undefined;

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
  resetRegistries();
  server = await startDev({
    root: ROOT,
    port: 0,
    env: {},
    roles: ['web'],
    refreshTabs: true,
    onReload: (_file, _ms, tabs) => landed(tabs),
  });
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
    expect(await heard()).toContain(before);

    const quiet = await save('apps/web/app/hello/page.test.ts', '// nothing a page shows\n');
    expect(quiet).toEqual({ tabs: 0, waitsFor: [] });
    expect((await page('/hello')).from).toBe(before);

    const source = DEV_FIXTURE_FILES[PAGE] ?? expect.unreachable('no page in the fixture');
    expect(await save(PAGE, source.replace('one', 'two'))).toEqual({ tabs: 1, waitsFor: [] });
    const after = await page('/hello');
    expect(after.text).toContain('generation two');
    expect(after.from).not.toBe(before);
    expect(await heard()).toBe(`data: {"generation":"${after.from}","ready":true}`);

    const broken = await save(PAGE, `${source}\nconst x = ;\n`);
    expect(broken.tabs).toBe(1);
    expect(broken.waitsFor).not.toEqual([]);
    expect(await heard()).toContain('"ready":false');
    // The page that did not load answers the overlay, and that is refreshed as a page is.
    expect((await page('/no-such-page')).from).not.toBe('');
    await stream?.cancel();
  },
  BOOT_TIMEOUT_MS,
);
