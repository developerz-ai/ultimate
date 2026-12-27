// What `x dev` tells the open tabs, asked of the real routes through the real pipeline: when a page
// is refreshed, when it waits, and that no number of tabs holds more than three connections.

import { afterEach, describe, expect, jest, spyOn, test } from 'bun:test';
import { drain, resetLifecycle } from '@ultimat3/core';
import { defineHttpConfig, html, httpServer } from '@ultimat3/http';
import { E2E_ROOT_ENV } from '@ultimat3/testing';
import { LEDGER_MOVED_FILE } from './dev-db-settled';
import {
  type DevRefresh,
  devRefresh,
  E2E_RUN_ENV,
  REFRESH_STREAMS,
  refreshesTabs,
  refreshOutcomeText,
} from './dev-refresh';
import { REFRESH_BEAT_MS, REFRESH_EVENTS_PATH, REFRESH_SCRIPT_PATH } from './dev-refresh-script';

const LOCAL = 'http://localhost:3000';
const PAGE = 'apps/web/app/posts/page.tsx';
const TEST = 'apps/web/app/posts/page.test.ts';
let refresh: DevRefresh | undefined;

afterEach(() => {
  refresh?.close();
  refresh = undefined;
  resetLifecycle();
});

const started = (waitsFor: readonly string[] = []): DevRefresh => {
  refresh = devRefresh({ devUrl: () => LOCAL, waitsFor });
  return refresh;
};

const ask = (
  of: Pick<DevRefresh, 'routes'>,
  path: string,
  headers: Record<string, string> = {},
  base = LOCAL,
) =>
  httpServer({
    routes: of.routes,
    config: defineHttpConfig({ dev: true, rateLimit: { scope: 'process' } }),
  }).fetch(new Request(`${base}${path}`, { headers }));

interface Tab {
  /** The next event, or `undefined` once the server ended the stream. */
  next(): Promise<{ readonly event: string; readonly data: string } | undefined>;
  leave(): Promise<void>;
}

const open = async (of: DevRefresh): Promise<Tab> => {
  const response = await ask(of, REFRESH_EVENTS_PATH);
  expect(response.headers.get('content-type')).toBe('text/event-stream');
  expect(response.headers.get('cache-control')).toContain('no-store');
  const reader = (response.body ?? expect.unreachable('no stream')).getReader();
  return {
    async next() {
      const { done, value } = await reader.read();
      if (done) return undefined;
      const [event = '', data = ''] = new TextDecoder().decode(value).trimEnd().split('\n');
      return { event: event.replace('event: ', ''), data: data.replace(/^data: ?/, '') };
    },
    leave: () => reader.cancel(),
  };
};

const pageOf = async (tab: Tab): Promise<{ generation: string; ready: boolean }> => {
  const said = await tab.next();
  expect(said?.event).toBe('page');
  return JSON.parse(said?.data ?? '{}');
};

const generationIn = (tag: string): string =>
  /data-generation="([^"]+)"/.exec(tag)?.[1] ?? expect.unreachable(`no generation in ${tag}`);

describe('what a tab hears', () => {
  test('the generation its page was rendered from, then the one a save landed', async () => {
    const of = started();
    const before = generationIn(of.tag());
    const tab = await open(of);
    expect(await pageOf(tab)).toEqual({ generation: before, ready: true });

    expect(of.land(PAGE, [])).toEqual({ tabs: 1, waitsFor: [] });
    const after = generationIn(of.tag());
    expect(after).not.toBe(before);
    expect(await pageOf(tab)).toEqual({ generation: after, ready: true });
  });

  test('a red generation is not one to show, and the green one after it is', async () => {
    const of = started();
    const tab = await open(of);
    await pageOf(tab);
    expect(of.land(PAGE, ['X_DB_DRIFT', 'X_DB_DRIFT'])).toEqual({
      tabs: 1,
      waitsFor: ['X_DB_DRIFT'],
    });
    expect((await pageOf(tab)).ready).toBe(false);
    of.land(PAGE, []);
    expect((await pageOf(tab)).ready).toBe(true);
  });

  test('a process that booted red says so to the tab that finds it', async () => {
    const tab = await open(started(['X_APP_MODULE_LOAD_FAILED']));
    expect((await pageOf(tab)).ready).toBe(false);
  });

  test('two processes never share a generation: a restart is a new page', () => {
    const first = generationIn(started().tag());
    refresh?.close();
    expect(generationIn(started().tag())).not.toBe(first);
  });
});

describe('from a save until the build that has it landed, no tab is ready', () => {
  const OTHER = 'apps/web/app/posts/list.tsx';

  test('a page is not shown while it is built, and what is saved meanwhile is waited for too', async () => {
    const of = started();
    const tab = await open(of);
    const { generation } = await pageOf(tab);
    of.touch(PAGE);
    of.touch(TEST);
    // Once, however many files a save has: the next word is the landing's.
    expect(await pageOf(tab)).toEqual({ generation, ready: false });
    of.take();
    of.touch(OTHER);
    // Nothing is said to be told yet: the tabs refresh with the build that has the later save.
    expect(of.land(PAGE, [])).toEqual({ tabs: 0, waitsFor: [] });
    const first = await pageOf(tab);
    expect([first.ready, first.generation === generation]).toEqual([false, false]);
    of.take();
    expect(of.land(OTHER, [])).toEqual({ tabs: 1, waitsFor: [] });
    expect(await pageOf(tab)).toEqual({ generation: generationIn(of.tag()), ready: true });
  });

  test('a test file alone ends as it began: the same page, ready again', async () => {
    const of = started();
    const tab = await open(of);
    const { generation } = await pageOf(tab);
    of.touch(TEST);
    expect(await pageOf(tab)).toEqual({ generation, ready: false });
    of.take();
    expect(of.land(TEST, [])).toEqual({ tabs: 0, waitsFor: [] });
    expect(await pageOf(tab)).toEqual({ generation, ready: true });
  });

  test('a page that waited for a test saved after it is told of when that one lands', async () => {
    const of = started();
    await open(of);
    of.touch(PAGE);
    of.take();
    of.touch(TEST);
    expect(of.land(PAGE, []).tabs).toBe(0);
    of.take();
    expect(of.land(TEST, []).tabs).toBe(1);
  });

  // The process says no more of it: it retires its worker, however long a job takes, and drains.
  test('a save that restarts the server is never ready here, for a tab that comes late either', async () => {
    const of = started();
    const tab = await open(of);
    await pageOf(tab);
    of.touch(PAGE);
    of.take();
    expect((await pageOf(tab)).ready).toBe(false);
    expect((await pageOf(await open(of))).ready).toBe(false);
  });
});

describe('which saves count', () => {
  test('a test file alone leaves the tab be; beside a page it does not', async () => {
    const of = started();
    await open(of);
    const before = generationIn(of.tag());
    of.touch(TEST);
    of.touch('apps/web/e2e/posts.e2e.test.ts');
    of.take();
    expect(of.land('apps/web/e2e/posts.e2e.test.ts', [])).toEqual({ tabs: 0, waitsFor: [] });
    // The watcher's second event for the same write: another build, and nothing touched since.
    expect(of.land(TEST, [])).toEqual({ tabs: 0, waitsFor: [] });
    expect(generationIn(of.tag())).toBe(before);

    of.touch(PAGE);
    of.touch(TEST);
    of.take();
    expect(of.land(TEST, []).tabs).toBe(1);
    expect(generationIn(of.tag())).not.toBe(before);
  });

  test('a page saved while a build runs is the next one’s, whichever file that is named for', async () => {
    const of = started();
    await open(of);
    of.touch(TEST);
    of.take();
    of.touch(PAGE);
    of.touch(TEST);
    expect(of.land(TEST, []).tabs).toBe(0);
    of.take();
    expect(of.land(TEST, []).tabs).toBe(1);
  });

  test('a build that failed is a red verdict on the page shown, and keeps its files for the next', async () => {
    const of = started();
    const tab = await open(of);
    const { generation } = await pageOf(tab);
    of.touch(PAGE);
    expect(await pageOf(tab)).toEqual({ generation, ready: false });
    of.take();
    of.fail(['X_BUILD_FAILED']);
    expect(await pageOf(tab)).toEqual({ generation, ready: false });
    // Said again by the next failure, and told to a tab that comes only now.
    of.fail(['X_BUILD_FAILED']);
    expect(await pageOf(tab)).toEqual({ generation, ready: false });
    expect((await pageOf(await open(of))).ready).toBe(false);
    of.touch(TEST);
    of.take();
    expect(of.land(TEST, [])).toEqual({ tabs: 2, waitsFor: [] });
    expect((await pageOf(tab)).ready).toBe(true);
  });

  test('a page whose build failed is told of with the next one that lands', async () => {
    const of = started();
    await open(of);
    of.touch(PAGE);
    of.take();
    of.touch(TEST);
    of.take();
    expect(of.land(TEST, []).tabs).toBe(1);
  });

  test('a test save that finds the build green again tells the tabs', () => {
    const of = started(['X_DB_DRIFT']);
    const red = generationIn(of.tag());
    of.land(TEST, []);
    expect(generationIn(of.tag())).not.toBe(red);
  });

  test('a migration applied beside this process touches no file and is a new page', () => {
    const of = started();
    const before = generationIn(of.tag());
    of.land(LEDGER_MOVED_FILE, []);
    expect(generationIn(of.tag())).not.toBe(before);
  });
});

describe('connections', () => {
  test('a tab past the third takes the oldest one’s place, which is told to rest', async () => {
    const of = started();
    const tabs = [];
    for (let index = 0; index <= REFRESH_STREAMS; index += 1) tabs.push(await open(of));
    const [oldest, ...held] = tabs;
    await pageOf(oldest ?? expect.unreachable('no tab'));
    expect(await oldest?.next()).toEqual({ event: 'rest', data: '' });
    expect(await oldest?.next()).toBeUndefined();
    expect(held).toHaveLength(REFRESH_STREAMS);
    expect(of.land(PAGE, []).tabs).toBe(REFRESH_STREAMS);
  });

  test('a tab that stopped reading has no beats waiting for it, and is told of the next save', async () => {
    jest.useFakeTimers();
    try {
      const of = started();
      const tab = await open(of);
      jest.advanceTimersByTime(REFRESH_BEAT_MS * 100);
      of.land(PAGE, []);
      expect([(await tab.next())?.event, (await tab.next())?.event]).toEqual(['page', 'page']);
      // Once it reads again, it hears that the server is there.
      const beat = tab.next();
      jest.advanceTimersByTime(REFRESH_BEAT_MS);
      expect(await beat).toEqual({ event: 'beat', data: '' });
    } finally {
      jest.useRealTimers();
    }
  });

  test('a tab that stopped reading has the newest verdict waiting, whatever number it missed', async () => {
    const of = started();
    const tab = await open(of);
    for (let save = 0; save < 50; save += 1) {
      of.touch(PAGE);
      of.take();
      of.land(PAGE, []);
    }
    const newest = generationIn(of.tag());
    expect((await pageOf(tab)).generation).not.toBe(newest);
    expect(await pageOf(tab)).toEqual({ generation: newest, ready: true });
    of.touch(PAGE);
    expect(await pageOf(tab)).toEqual({ generation: newest, ready: false });
  });

  test('a stream that ends says first what its tab was behind by', async () => {
    const of = started();
    const [tab, evicted] = [await open(of), await open(of)];
    of.land(PAGE, []);
    const newest = generationIn(of.tag());
    of.close();
    for (const each of [tab, evicted]) {
      expect((await pageOf(each)).generation).not.toBe(newest);
      expect(await pageOf(each)).toEqual({ generation: newest, ready: true });
      expect(await each.next()).toBeUndefined();
    }
  });

  test('a tab that has not read its last word is given no second one, not even that it lost its place', async () => {
    const full: string[] = [];
    const real = ReadableStreamDefaultController.prototype.enqueue;
    const given = spyOn(ReadableStreamDefaultController.prototype, 'enqueue').mockImplementation(
      function (this: ReadableStreamDefaultController, chunk) {
        const text = chunk instanceof Uint8Array ? new TextDecoder().decode(chunk) : '';
        if ((this.desiredSize ?? 0) <= 0) full.push(text);
        real.call(this, chunk);
      },
    );
    try {
      const of = started();
      const oldest = await open(of);
      for (let index = 0; index < REFRESH_STREAMS; index += 1) await open(of);
      expect(given).toHaveBeenCalledTimes(REFRESH_STREAMS + 1);
      expect((await oldest.next())?.event).toBe('page');
      expect((await oldest.next())?.event).toBe('rest');
      expect(await oldest.next()).toBeUndefined();
      expect(full).toEqual([]);
    } finally {
      given.mockRestore();
    }
  });

  test('a drain ends the stream of a tab that has not read that it lost its place', async () => {
    const of = started();
    const oldest = await open(of);
    for (let index = 0; index < REFRESH_STREAMS; index += 1) await open(of);
    of.close();
    const said = [await oldest.next(), await oldest.next(), await oldest.next()];
    expect(said.map((one) => one?.event)).toEqual(['page', 'rest', undefined]);
  });

  test('a tab that left is counted no more', async () => {
    const of = started();
    const tab = await open(of);
    await tab.leave();
    expect(of.land(PAGE, []).tabs).toBe(0);
  });

  test('a drain ends every stream at its first phase and holds no new one', async () => {
    const of = started();
    const tab = await open(of);
    await pageOf(tab);
    await drain('test');
    expect(await tab.next()).toBeUndefined();
    // The pipeline refuses a stopped process itself; the route alone is asked here.
    resetLifecycle();
    expect((await ask(of, REFRESH_EVENTS_PATH)).status).toBe(204);
  });
});

describe('who is answered', () => {
  test('this machine, by its own name, from its own pages', async () => {
    const of = started();
    for (const path of [REFRESH_SCRIPT_PATH, REFRESH_EVENTS_PATH]) {
      expect((await ask(of, path, {}, 'http://evil.example')).status).toBe(421);
      expect((await ask(of, path, { 'x-forwarded-for': '10.0.0.8' })).status).toBe(403);
    }
    const foreign = await ask(of, REFRESH_EVENTS_PATH, {
      origin: 'https://evil.example',
      'sec-fetch-site': 'cross-site',
    });
    expect(foreign.status).toBe(403);
  });

  test('and a page names the script to nobody else: not over the LAN, nor through a tunnel', async () => {
    const of = started();
    const page = of.page({
      method: 'GET',
      path: '/hello',
      meta: { name: 'hello', auth: 'public' },
      handler: () => html(`<head>${of.tag()}</head><p>hello</p>`),
    });
    const body = async (...as: [headers?: Record<string, string>, base?: string]) =>
      (await ask({ routes: [page] }, '/hello', ...as)).text();
    expect(await body()).toBe(`<head>${of.tag()}</head><p>hello</p>`);
    const bare = '<head></head><p>hello</p>';
    expect(await body({}, 'http://192.168.1.20:3000')).toBe(bare);
    expect(await body({ 'x-forwarded-for': '10.0.0.8' })).toBe(bare);
  });
});

describe('where it is off', () => {
  test('the name the e2e run is known by is the one the gate sets', () => {
    expect(E2E_RUN_ENV).toBe(E2E_ROOT_ENV);
  });

  test('a stamped build and an e2e run', () => {
    expect(refreshesTabs({})).toBe(true);
    expect(refreshesTabs({ BUILD_ID: '' })).toBe(true);
    expect(refreshesTabs({ BUILD_ID: 'b2' })).toBe(false);
    expect(refreshesTabs({ [E2E_ROOT_ENV]: '/app' })).toBe(false);
  });
});

test('the reload line ends with what the tabs were told', () => {
  expect(refreshOutcomeText({ tabs: 0, waitsFor: ['X_DB_DRIFT'] })).toBe('');
  expect(refreshOutcomeText({ tabs: 2, waitsFor: [] })).toBe(', 2 open tab(s) told to refresh');
  expect(refreshOutcomeText({ tabs: 1, waitsFor: ['X_DB_DRIFT'] })).toBe(
    ', 1 open tab(s) wait for X_DB_DRIFT to clear: see /_x/services',
  );
});
