// A page that asks to be answered from the kept copy (`strategy: 'cache-first'` or
// `'stale-while-revalidate'`), in the emitted worker, executed: the copy at once, on any network, and
// what must still reach the network behind it — the browser's preload, a new build, a refresh.

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import {
  APP_UPDATE_MESSAGE,
  CLIENT_NAVIGATION_HEADER,
  CLIENT_NAVIGATION_REFRESH_HEADER,
} from '@ultimat3/core';
import { generateServiceWorker } from './service-worker';
import { config, SwRequest, swHarness } from './service-worker-harness-fixture';
import { turns } from './service-worker-last-member-fixture';
import type { PwaRoute, StrategyName } from './strategies';

const routes: readonly PwaRoute[] = [
  // The install fetches this one, a visit the other.
  {
    path: '/deck',
    surface: 'app',
    mode: 'ssr',
    offline: 'precache',
    strategy: 'cache-first',
  },
  {
    path: '/board',
    surface: 'app',
    mode: 'ssr',
    offline: 'runtime',
    strategy: 'stale-while-revalidate',
  },
  { path: '/news', surface: 'site', mode: 'ssr', offline: 'runtime' },
];

/** A worker that holds a copy of both pages, on a server that has said something newer since. */
const holding = async () => {
  const sw = swHarness();
  sw.load(generateServiceWorker(routes, config, 'build-1').source);
  sw.answerWith(() => new Response('kept'));
  await sw.install();
  await sw.respondNavigate('/board');
  sw.answerWith(() => new Response('newer'));
  sw.fetched.length = 0;
  sw.messages.length = 0;
  return sw;
};

const lost: unknown[] = [];
const hear = (reason: unknown): void => void lost.push(reason);
beforeAll(() => void process.on('unhandledRejection', hear));
afterAll(() => void process.off('unhandledRejection', hear));

describe.each(['/deck', '/board'])('%s', (path) => {
  test('is answered from the copy, online and offline, whatever became of the preload', async () => {
    const sw = await holding();
    expect(await (await sw.respond(path, true)).text()).toBe('kept');

    const away = await holding();
    away.goOffline();
    // Rejected by the browser, and heard by nobody but the worker.
    const { promise, reject } = Promise.withResolvers<Response | undefined>();
    const answer = away.respond(path, true, promise);
    reject(new TypeError('no network'));
    expect(await (await answer).text()).toBe('kept');
    await away.settled();
    await Bun.sleep(0);
    expect(lost).toEqual([]);
    expect(away.lateWaitUntil).toEqual([]);
  });

  test('says there is a new build when the preload behind the copy comes from one', async () => {
    const sw = await holding();
    const { promise, resolve } = Promise.withResolvers<Response | undefined>();
    const answer = await sw.respond(path, true, promise);
    expect(await answer.text()).toBe('kept');
    // The page is on screen; the browser may stop a worker no event of which still waits.
    let waiting = true;
    const settled = sw.settled().then(() => {
      waiting = false;
    });
    await Bun.sleep(0);
    expect(waiting).toBe(true);
    sw.findWindowsAfter(turns);
    resolve(new Response('newer', { headers: { 'x-ultimate-build': 'build-2' } }));
    await settled;
    expect(sw.messages).toContainEqual({ type: APP_UPDATE_MESSAGE, to: 'build-2' });
  });

  test('is asked of the network by a refresh, and the copy is the answer only without one', async () => {
    const refresh = () =>
      new SwRequest(path, {
        headers: {
          [CLIENT_NAVIGATION_HEADER]: 'soft',
          [CLIENT_NAVIGATION_REFRESH_HEADER]: '1',
        },
      });
    const sw = await holding();
    expect(await (await sw.request(refresh())).text()).toBe('newer');
    // And that is what the next visit gets.
    expect(await (await sw.respond(path, true)).text()).toBe('newer');

    const away = await holding();
    away.goOffline();
    expect(await (await away.request(refresh())).text()).toBe('kept');
  });

  test('a visit of the client router is a visit: the copy, at once', async () => {
    const sw = await holding();
    const soft = new SwRequest(path, { headers: { [CLIENT_NAVIGATION_HEADER]: 'soft' } });
    expect(await (await sw.respond(soft)).text()).toBe('kept');
  });
});

test('a script is answered from its copy, whatever a page sends with it', async () => {
  const sw = swHarness();
  const assets = { ...config, runtimeAssets: ['/islands/'] };
  sw.load(generateServiceWorker(routes, assets, 'build-1').source);
  sw.answerWith(() => new Response('kept'));
  await sw.install();
  const script = () =>
    new SwRequest('/islands/board.js', { headers: { [CLIENT_NAVIGATION_REFRESH_HEADER]: '1' } });
  await sw.request(script());
  sw.answerWith(() => new Response('newer'));
  expect(await (await sw.request(script())).text()).toBe('kept');
});

test('the new copy behind a stale one is the preload, not a second request', async () => {
  const sw = await holding();
  const answer = await sw.respondNavigate('/board', Promise.resolve(new Response('preloaded')));
  expect(await answer.text()).toBe('kept');
  expect(sw.fetched).toEqual([]);
  expect(await (await sw.respond('/board', true)).text()).toBe('preloaded');
});

test('a worker with no such page is emitted as it was: what a refresh needs costs it nothing', () => {
  const plain = (strategy?: StrategyName) =>
    generateServiceWorker(
      [
        {
          path: '/news',
          surface: 'site',
          mode: 'ssr',
          offline: 'runtime',
          ...(strategy === undefined ? {} : { strategy }),
        },
      ],
      config,
      'build-1',
    ).source;
  // Compared as booleans: the worker is too long to print.
  expect(plain().includes('COPY_FIRST')).toBe(false);
  expect(plain().includes('pre.catch')).toBe(false);
  expect(plain('cache-first').includes('COPY_FIRST')).toBe(true);
});
