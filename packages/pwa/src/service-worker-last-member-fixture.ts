/**
 * One device, two members, and `personalPages: 'last-member'`: what `service-worker-last-member.test.ts`
 * and `service-worker-member-note.test.ts` both start from. Test-only, as the harness is.
 */

import { expect } from 'bun:test';
import type { ServiceWorkerConfig } from './service-worker';
import { generateServiceWorker } from './service-worker';
import type { StubCache } from './service-worker-harness-fixture';
import { config, swHarness } from './service-worker-harness-fixture';
import type { PwaRoute } from './strategies';

const lastMember: ServiceWorkerConfig = {
  ...config,
  offline: { ...config.offline, personalPages: 'last-member', neverCache: ['/session/'] },
};
const routes: readonly PwaRoute[] = [
  { path: '/feed', surface: 'app', mode: 'stream', offline: 'runtime' },
  { path: '/about', surface: 'site', mode: 'isr', offline: 'runtime' },
  { path: '/news', surface: 'site', mode: 'ssr', offline: 'runtime' },
  { path: '/pay', surface: 'app', mode: 'ssr', offline: 'network-only' },
  { path: '/terms', surface: 'site', mode: 'static', offline: 'precache' },
];

/** A body whose first part has arrived, and whose end is the test's to choose. */
export function openBody(): {
  readonly body: ReadableStream<Uint8Array>;
  end(): void;
  fail(): void;
} {
  let control: ReadableStreamDefaultController<Uint8Array> | undefined;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      control = controller;
      controller.enqueue(new TextEncoder().encode('first chunk'));
    },
  });
  return {
    body,
    end: () => control?.close(),
    fail: () => control?.error(new TypeError('the connection was lost')),
  };
}

/** Every step the harness has is a promise, so a count of turns is all of them, on any runner. */
export const turns = async (): Promise<void> => {
  for (let turn = 0; turn < 10; turn += 1) await new Promise<void>((done) => setTimeout(done, 0));
};

export const pageOf = (
  member: string,
  body: BodyInit,
  headers: Record<string, string> = {},
): Response =>
  new Response(body, {
    headers: { 'cache-control': 'private, no-store', 'x-ultimate-scope': member, ...headers },
  });

/** A device with ana's `/feed` on it, and what any page answers next. */
export async function sharedDevice() {
  const sw = swHarness();
  /** The browser starting the worker: at first, and after it stopped it. The caches stay. */
  const start = (): void => sw.load(generateServiceWorker(routes, lastMember, 'build-1').source);
  start();
  await sw.install();
  const answer = async (path: string, page: () => Response | Promise<Response>): Promise<void> => {
    sw.answerWith((request) =>
      new URL(request.url).pathname === path ? Promise.resolve(page()) : undefined,
    );
    await sw.respond(path);
    await turns();
  };
  /** A request on its way, and its answer whenever the test says. */
  const askLate = async (path: string) => {
    let arrive: (page: Response) => void = () => {};
    sw.answerWith(
      () =>
        new Promise<Response>((resolve) => {
          arrive = resolve;
        }),
    );
    const late = sw.respond(path);
    await turns();
    return { late, arrive };
  };
  const offline = async (path: string): Promise<string> => {
    sw.goOffline();
    const shown = sw.respond(path, true).then((response) => response.text());
    await turns();
    // Past the longest an offline reader waits for a copy still being made.
    sw.advance(2_000);
    const text = await shown;
    sw.goOnline();
    return text;
  };
  /** The members the device holds a cache of pages for: `x-pages-build-1~ana`, for each cache. */
  const partitions = (): string[] =>
    [...sw.caches.keys()].flatMap((name) => {
      const [pages, member] = name.split('~');
      return member === undefined ? [] : [`${pages}~${member}`];
    });
  /** The first cache of a member's pages. */
  const pagesFor = (member: string): StubCache => {
    const held = [...sw.caches].find(([name]) => name.split('~')[1] === member)?.[1];
    return held ?? expect.unreachable(`the device holds no page for ${member}`);
  };
  await answer('/feed', () => pageOf('ana', 'the feed of ana'));
  expect(await offline('/feed')).toBe('the feed of ana');
  return { sw, start, answer, askLate, offline, partitions, pagesFor };
}
