// The worker script a page names is its build's, and the server that answers for it may be the next
// build's: a rolling deploy, a document a CDN kept. The answer is a 404, a browser says so in one `error`
// event on the `SharedWorker`, and nobody listened: the page dialled a worker that never started, over
// and over, and its live reads stayed pending for as long as it was open.

import { describe, expect, test } from 'bun:test';
import type { SharedWorkerLike } from './socket-host';
import {
  answeringNode,
  engineFor,
  openPage,
  PlayedTime,
  settle,
  sharedWorker,
} from './socket-stack-fixture';
import { BROWSER_RECONNECT_MAX_MS } from './thundering-herd';

/** A `SharedWorker` whose script is not there: the constructor returns, then `error` fires. */
function missingWorker(): { readonly Worker: SharedWorkerLike; readonly started: () => number } {
  let started = 0;
  const Worker: SharedWorkerLike = class {
    readonly port = new MessageChannel().port1;
    onerror: (() => void) | null = null;
    constructor() {
      started += 1;
      setImmediate(() => this.onerror?.());
    }
  };
  return { Worker, started: () => started };
}

/** A script of this case's own: a page remembers for its life which one would not start. */
const goneScript = (): string => `/_x/assets/sync-worker/gone-${crypto.randomUUID()}.js`;

describe('a page whose worker script is gone', () => {
  test('is live over an engine of its own, within a redial', async () => {
    const time = new PlayedTime();
    const { dials, dial } = answeringNode(time);
    const { Worker, started } = missingWorker();
    const page = openPage(time, {
      worker: Worker,
      workerUrl: goneScript(),
      engine: () => engineFor(time, dial),
    });
    await time.play(BROWSER_RECONNECT_MAX_MS);
    expect(page.connected).toBe(true);
    expect(dials).toHaveLength(1);
    // And it is not asked for again: the next dial of this page has no worker to wait for.
    page.connect();
    await settle();
    expect(page.connected).toBe(true);
    expect(started()).toBe(1);
  });

  test('is told of the newer build it was refused by', async () => {
    const time = new PlayedTime();
    const { dial } = answeringNode(time, () => 'b2');
    const page = openPage(time, {
      worker: missingWorker().Worker,
      workerUrl: goneScript(),
      engine: () => engineFor(time, dial),
    });
    await time.play(BROWSER_RECONNECT_MAX_MS);
    expect(page.appUpdateAvailable()).toBe('b2');
  });

  test('another script is another worker: one that starts is used', async () => {
    const time = new PlayedTime();
    const { dial } = answeringNode(time);
    const engine = engineFor(time, dial);
    const page = openPage(time, {
      worker: sharedWorker(engine),
      workerUrl: '/_x/assets/sync-worker/here.js',
      engine: () => expect.unreachable('the worker is there'),
    });
    await time.play(BROWSER_RECONNECT_MAX_MS);
    expect(page.connected).toBe(true);
    expect(engine.ports).toBe(1);
  });
});
