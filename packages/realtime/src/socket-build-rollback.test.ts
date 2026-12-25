// A deploy that was rolled back. The shared engine remembered the newer build it once met and told
// every page of the older one, for as long as any tab was open: "a new version is ready", a reload, the
// same page, the same word. An app that reloads by itself on it never stopped.

import { expect, test } from 'bun:test';
import {
  answeringNode,
  engineFor,
  openPage,
  PlayedTime,
  settle,
  sharedWorker,
} from './socket-stack-fixture';
import { BROWSER_RECONNECT_MAX_MS, reconnectFrame } from './thundering-herd';

test('the node is back on the build the pages carry: nobody is told to update any more', async () => {
  const time = new PlayedTime();
  let serving = 'b2';
  const { dials, dial } = answeringNode(time, () => serving);
  const worker = sharedWorker(engineFor(time, dial));
  const open = openPage(time, { worker });
  await settle();
  expect(open.appUpdateAvailable()).toBe('b2');

  serving = 'b1';
  dials[0]?.deliver(reconnectFrame(0, 'drain'));
  await time.play(2 * BROWSER_RECONNECT_MAX_MS);
  expect(dials).toHaveLength(2);
  expect(open.appUpdateAvailable()).toBeNull();
  // The reload the notice asked for: the same build, on the same worker.
  const reloaded = openPage(time, { worker });
  await time.play(60_000);
  expect(reloaded.connected).toBe(true);
  expect(reloaded.appUpdateAvailable()).toBeNull();
});

test('a node that is still newer goes on saying so, to every page', async () => {
  const time = new PlayedTime();
  const { dials, dial } = answeringNode(time, () => 'b2');
  const worker = sharedWorker(engineFor(time, dial));
  const open = openPage(time, { worker });
  await settle();
  dials[0]?.deliver(reconnectFrame(0, 'drain'));
  await time.play(60_000);
  const reloaded = openPage(time, { worker });
  await time.play(60_000);
  expect([open, reloaded].map((one) => one.appUpdateAvailable())).toEqual(['b2', 'b2']);
});
