// "Is there a newer build?", asked by a page of the emitted worker, executed. The notice goes out once,
// when the worker activates or meets another build; what a page mounts after that has to ask.

import { describe, expect, test } from 'bun:test';
import { APP_UPDATE_MESSAGE } from '@ultimat3/core';
import { generateServiceWorker } from './service-worker';
import { config, swHarness } from './service-worker-harness-fixture';
import type { PwaRoute } from './strategies';

const routes: readonly PwaRoute[] = [
  { path: '/news', surface: 'site', mode: 'ssr', offline: 'runtime' },
];

const worker = () => {
  const sw = swHarness();
  sw.load(generateServiceWorker(routes, config, 'build-2').source);
  return sw;
};

const asked = async (sw: ReturnType<typeof swHarness>): Promise<unknown[]> => {
  const answers: unknown[] = [];
  await sw.message({ type: APP_UPDATE_MESSAGE }, (data) => answers.push(data));
  return answers;
};

describe('a page asks the worker for the newest build', () => {
  test('one that listened too late for the notice gets it now, and nobody else does again', async () => {
    const sw = worker();
    await sw.activate();
    expect(sw.messages).toEqual([{ type: APP_UPDATE_MESSAGE, to: 'build-2' }]);
    expect(await asked(sw)).toEqual([{ type: APP_UPDATE_MESSAGE, to: 'build-2' }]);
    expect(sw.messages).toHaveLength(1);
  });

  test('a worker that met a newer build names that one, not its own', async () => {
    const sw = worker();
    const newer = new Response('new', { headers: { 'x-ultimate-build': 'build-3' } });
    await sw.respondNavigate('/news', Promise.resolve(newer));
    expect(await asked(sw)).toEqual([{ type: APP_UPDATE_MESSAGE, to: 'build-3' }]);
  });

  test('so does one the server refused as stale', async () => {
    const sw = worker();
    sw.answerWith((request) =>
      request.headers.get('x-ultimate-build') === 'build-2'
        ? new Response('stale', { status: 409, headers: { 'x-ultimate-build': 'build-3' } })
        : undefined,
    );
    await sw.request('/news');
    expect(await asked(sw)).toEqual([{ type: APP_UPDATE_MESSAGE, to: 'build-3' }]);
  });

  test('a message without a window to answer is left alone', async () => {
    const sw = worker();
    await sw.message({ type: APP_UPDATE_MESSAGE });
    expect(sw.messages).toEqual([]);
  });
});
