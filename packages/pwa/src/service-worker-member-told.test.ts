// `personalPages: 'last-member'`: which answers tell the worker whose the device is. Every one it
// hears, kept or not, and none it does not. What it does once it knows is
// `service-worker-last-member.test.ts`'s.

import { describe, expect, test } from 'bun:test';
import { openBody, pageOf, sharedDevice, turns } from './service-worker-last-member-fixture';

type Device = Awaited<ReturnType<typeof sharedDevice>>;

const OFFLINE = 'bytes for /offline';
const HIS = ['x-pages-build-1~ben'];

/** A navigation the browser has sent already, while the worker was starting. */
const navigate = async ({ sw }: Device, path: string, page: Response): Promise<Response> => {
  const answer = await sw.respond(path, true, Promise.resolve(page));
  await turns();
  return answer;
};

describe("personalPages: 'last-member', an answer that is not kept tells whose the device is", () => {
  const says = (status: number): Response => {
    const page = pageOf('ben', 'ben');
    return new Response(page.body, { status, headers: page.headers });
  };

  test.each([
    ['a page that is never stored', '/pay', 200],
    ['a page there is none of', '/about', 404],
    ['a page that failed', '/pay', 500],
    ['a page every visitor holds', '/terms', 200],
  ])('%s: the member before is gone', async (_what, path, status) => {
    const { sw, start, answer, offline, partitions } = await sharedDevice();
    await answer(path, () => says(status));
    expect(await offline('/feed')).toBe(OFFLINE);
    expect(partitions()).toEqual(HIS);
    // Written down, too, for the worker the browser starts next.
    start();
    expect(await offline('/feed')).toBe(OFFLINE);
    expect(sw.lateWaitUntil).toEqual([]);
  });

  test('a page under `neverCache` that the browser asked for ahead of the worker', async () => {
    const device = await sharedDevice();
    const page = await navigate(device, '/session/start', pageOf('ben', 'hello ben'));
    expect(await page.text()).toBe('hello ben');
    expect(await device.offline('/feed')).toBe(OFFLINE);
    expect(device.partitions()).toEqual(HIS);
  });

  test('the page a new deploy answers with once this worker is found to be old', async () => {
    const device = await sharedDevice();
    let asked = 0;
    await device.answer('/pay', () => {
      asked += 1;
      return asked === 1
        ? new Response('stale', { status: 409, headers: { 'x-ultimate-build': 'build-2' } })
        : pageOf('ben', 'pay ben', { 'x-ultimate-build': 'build-2' });
    });
    expect(asked).toBe(2);
    expect(await device.offline('/feed')).toBe(OFFLINE);
  });

  test('ana’s, asked for before ben’s and later than it, takes nothing of his', async () => {
    const { answer, askLate, offline, partitions } = await sharedDevice();
    const { late, arrive } = await askLate('/pay');
    await answer('/feed', () => pageOf('ben', 'the feed of ben'));
    arrive(pageOf('ana', 'pay ana'));
    expect(await (await late).text()).toBe('pay ana');
    await turns();
    expect(await offline('/feed')).toBe('the feed of ben');
    expect(partitions()).toEqual(HIS);
  });

  test('ana’s own, and one that names nobody, remove nothing of hers', async () => {
    const { answer, offline } = await sharedDevice();
    await answer('/pay', () => pageOf('ana', 'pay ana'));
    await answer('/pay', () => new Response('sign in', { status: 401 }));
    expect(await offline('/feed')).toBe('the feed of ana');
  });
});

describe("personalPages: 'last-member', what a member's pages cost the device", () => {
  /** How often the worker has asked for the name of every cache there is. */
  const listings = ({ sw }: Device): (() => number) => {
    let asked = 0;
    const names = sw.caches.keys.bind(sw.caches);
    sw.caches.keys = () => {
      asked += 1;
      return names();
    };
    return () => asked;
  };

  test('the caches are gone through once, when the member changes, and not for a page of theirs', async () => {
    const device = await sharedDevice();
    const asked = listings(device);
    await device.answer('/pay', () => pageOf('ana', 'pay ana'));
    await device.answer('/feed', () => pageOf('ana', 'the feed of ana, again'));
    expect(asked()).toBe(0);
    // Kept by the strategy and heard by the event: one answer, and one change.
    await device.answer('/feed', () => pageOf('ben', 'the feed of ben'));
    expect(asked()).toBe(1);
    await device.answer('/news', () => pageOf('ben', 'the news of ben'));
    expect(asked()).toBe(1);
    expect(device.partitions()).toEqual(HIS);
  });

  test('a member has arrived when every deletion has ended, not when the first is refused', async () => {
    const device = await sharedDevice();
    const { sw, answer, offline, partitions } = device;
    // Of a member before ana, which the browser would not remove then either.
    sw.caches.set('x-pages-build-1~cleo~0.5', device.pagesFor('ana'));
    const remove = sw.caches.delete.bind(sw.caches);
    let removed: () => void = () => {};
    const slow = new Promise<void>((resolve) => {
      removed = resolve;
    });
    sw.caches.delete = ((name: string) =>
      name.includes('~cleo~')
        ? Promise.reject(new DOMException('the disk is full', 'UnknownError'))
        : slow.then(() => remove(name))) as never;
    await answer('/feed', () => pageOf('ben', 'the feed of ben'));
    let arrived = false;
    const event = sw.settled().then(() => {
      arrived = true;
    });
    await turns();
    // An event that has ended is a worker the browser may stop, with ana's pages still to go.
    expect(arrived).toBe(false);
    expect(partitions()).toContain('x-pages-build-1~ana');
    removed();
    await event;
    expect(partitions().sort()).toEqual(['x-pages-build-1~ben', 'x-pages-build-1~cleo']);
    expect(await offline('/feed')).toBe('the feed of ben');
  });

  test('what the browser would not remove is asked for again with the next answer, till it is gone', async () => {
    const device = await sharedDevice();
    const remove = device.sw.caches.delete.bind(device.sw.caches);
    device.sw.caches.delete = () => {
      throw new DOMException('the disk is full', 'UnknownError');
    };
    await device.answer('/feed', () => pageOf('ben', 'the feed of ben'));
    device.sw.caches.delete = remove;
    await device.answer('/pay', () => pageOf('ben', 'pay ben'));
    expect(device.partitions()).toEqual(HIS);
    expect(await device.offline('/feed')).toBe('the feed of ben');
  });
});

// The scope of a page rendered for nobody is there, and empty.
test('a page for a visitor who has not signed in ends the member’s pages, and is kept for nobody', async () => {
  const { answer, offline, partitions } = await sharedDevice();
  await answer('/feed', () => pageOf('', 'sign in to see your feed'));
  expect(await offline('/feed')).toBe(OFFLINE);
  expect(partitions()).toEqual([]);
});

// Nobody can hear what the browser fetches past the worker. The next page of a member tells.
test('an address the worker leaves to the browser says nothing: her pages stay until the next page', async () => {
  const { sw, answer, offline } = await sharedDevice();
  await expect(sw.respond('/session/who')).rejects.toThrow('no handler answered');
  expect(await offline('/feed')).toBe('the feed of ana');
  await answer('/pay', () => pageOf('ben', 'pay ben'));
  expect(await offline('/feed')).toBe(OFFLINE);
});

test('the event of a private page lasts as long as its copy takes, and holds up no other page', async () => {
  const { sw, answer, offline } = await sharedDevice();
  const slow = openBody();
  await answer('/news', () => pageOf('ana', slow.body));
  let ended = false;
  const event = sw.settled().then(() => {
    ended = true;
  });
  await answer('/feed', () => pageOf('ana', 'the feed of today'));
  expect(await offline('/feed')).toBe('the feed of today');
  // An event that has ended is a worker the browser may stop, with the copy half made.
  expect(ended).toBe(false);
  slow.end();
  await event;
  expect(await offline('/news')).toBe('first chunk');
});
