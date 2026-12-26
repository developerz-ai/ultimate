// `personalPages: 'last-member'`: whose the device is, for the worker the browser starts next. It
// stops one within seconds and the kept pages stay, so the answer has to be on the device too, also
// when the browser would not remove the pages of the member before. While one worker lives, the
// order of answers is `service-worker-last-member.test.ts`'s.

import { describe, expect, test } from 'bun:test';
import type { StubCache } from './service-worker-harness-fixture';
import { openBody, pageOf, sharedDevice, turns } from './service-worker-last-member-fixture';

type Device = Awaited<ReturnType<typeof sharedDevice>>;

const OFFLINE = 'bytes for /offline';
const HERS = 'x-pages-build-1~ana';

/** The browser removes no cache from here on, and ana's pages stay. */
const removesNothing = ({ sw }: Device): void => {
  sw.caches.delete = () => {
    throw new DOMException('the disk is full', 'UnknownError');
  };
};

/** Where the worker writes down whose the device is. */
const notes = ({ sw }: Device): StubCache =>
  sw.caches.get('x-runtime-build-1') ?? expect.unreachable('the worker has written nothing down');

/** Runs once the worker has read that note, and before it hears what it says. */
const whileReading = (device: Device, meanwhile: () => Promise<void>): void => {
  const cache = notes(device);
  const read = cache.match.bind(cache);
  cache.match = async (request, options) => {
    const found = await read(request, options);
    cache.match = read;
    await meanwhile();
    return found;
  };
};

describe("personalPages: 'last-member', in a worker the browser has stopped and started", () => {
  test('the member before is not shown, though the browser kept her pages', async () => {
    const device = await sharedDevice();
    removesNothing(device);
    await device.answer('/about', () => pageOf('ben', 'about ben'));
    device.start();
    expect(device.partitions()).toContain(HERS);
    expect(await device.offline('/feed')).toBe(OFFLINE);
  });

  test('nor when the page that named the next member was lost on its way', async () => {
    const device = await sharedDevice();
    removesNothing(device);
    const lost = openBody();
    await device.answer('/about', () => pageOf('ben', lost.body));
    lost.fail();
    await turns();
    device.start();
    expect(await device.offline('/feed')).toBe(OFFLINE);
  });

  test('nor after a sign-out that could not remove them', async () => {
    const device = await sharedDevice();
    removesNothing(device);
    await expect(device.sw.message({ type: 'clear-pages' })).rejects.toThrow('the disk is full');
    device.start();
    expect(device.partitions()).toContain(HERS);
    expect(await device.offline('/feed')).toBe(OFFLINE);
  });

  test('nor when there was no room to write down who came next', async () => {
    const device = await sharedDevice();
    removesNothing(device);
    notes(device).put = () => Promise.reject(new DOMException('no room', 'QuotaExceededError'));
    await device.answer('/about', () => pageOf('ben', 'about ben'));
    device.start();
    expect(await device.offline('/feed')).toBe(OFFLINE);
  });

  test('a member who could not be written down is with their next answer', async () => {
    const device = await sharedDevice();
    const cache = notes(device);
    const write = cache.put.bind(cache);
    cache.put = () => Promise.reject(new DOMException('no room', 'QuotaExceededError'));
    await device.answer('/feed', () => pageOf('ben', 'the feed of ben'));
    cache.put = write;
    await device.answer('/feed', () => pageOf('ben', 'the feed of ben, again'));
    device.start();
    expect(await device.offline('/feed')).toBe('the feed of ben, again');
  });

  test('when nothing says whose the device is, nobody’s page is shown', async () => {
    const device = await sharedDevice();
    device.sw.caches.delete('x-runtime-build-1');
    device.start();
    expect(device.partitions()).toEqual([HERS]);
    expect(await device.offline('/feed')).toBe(OFFLINE);
  });

  test('nor when the browser cannot read it', async () => {
    const device = await sharedDevice();
    notes(device).match = () => Promise.reject(new DOMException('unreadable', 'UnknownError'));
    device.start();
    expect(await device.offline('/feed')).toBe(OFFLINE);
  });

  test('the member it belongs to still has their pages, however often it is started', async () => {
    const device = await sharedDevice();
    device.start();
    expect(await device.offline('/feed')).toBe('the feed of ana');
    await device.answer('/feed', () => pageOf('ben', 'the feed of ben'));
    device.start();
    device.start();
    expect(await device.offline('/feed')).toBe('the feed of ben');
  });

  test.each([
    ['ben answers', 'ben'],
    ['the member signs out', undefined],
  ] as const)('read while %s: what was written before it does not count', async (_when, next) => {
    const device = await sharedDevice();
    removesNothing(device);
    device.start();
    let read = false;
    let left: Promise<unknown> = Promise.resolve();
    whileReading(device, async () => {
      read = true;
      device.sw.goOnline();
      if (next !== undefined) return device.answer('/about', () => pageOf(next, 'about ben'));
      // Not waited for in here: it is written down after this read, not in the middle of it.
      left = device.sw.message({ type: 'clear-pages' }).catch((refused: unknown) => refused);
      await turns();
    });
    device.sw.goOffline();
    const shown = await device.sw.respond('/feed', true);
    expect(await shown.text()).toBe(OFFLINE);
    expect(read).toBe(true);
    if (next === undefined) expect(String(await left)).toContain('the disk is full');
    device.start();
    expect(await device.offline('/feed')).toBe(OFFLINE);
  });

  test('two members a moment apart: the last one is written down, however slow the first was', async () => {
    const device = await sharedDevice();
    const cache = notes(device);
    const write = cache.put.bind(cache);
    let land: () => void = () => {};
    const slow = new Promise<void>((resolve) => {
      land = resolve;
    });
    cache.put = async (request, response) => {
      cache.put = write;
      await slow;
      return write(request, response);
    };
    await device.answer('/feed', () => pageOf('ben', 'the feed of ben'));
    await device.answer('/feed', () => pageOf('cleo', 'the feed of cleo'));
    land();
    await turns();
    device.start();
    expect(await device.offline('/feed')).toBe('the feed of cleo');
  });

  // Every step between an answer and what is written of it is one the other event can fall into.
  const steps = Array.from({ length: 40 }, (_, step) => step);
  const wait = async (step: number): Promise<void> => {
    for (let turn = 0; turn < step; turn += 1) await Promise.resolve();
  };

  test.each(steps)(
    'a sign-out %d steps into ana’s answer is what the next worker reads',
    async (step) => {
      const device = await sharedDevice();
      device.start();
      removesNothing(device);
      const last = await device.askLate('/news');
      last.arrive(pageOf('ana', 'the news of ana'));
      await wait(step);
      await device.sw.message({ type: 'clear-pages' }).catch(() => {});
      await turns();
      device.start();
      expect(await device.offline('/feed')).toBe(OFFLINE);
    },
  );

  test.each(steps)(
    'the next member %d steps into ana’s answer is whom the next worker reads',
    async (step) => {
      const device = await sharedDevice();
      device.start();
      const hers = await device.askLate('/news');
      const his = await device.askLate('/feed');
      hers.arrive(pageOf('ana', 'the news of ana'));
      await wait(step);
      his.arrive(pageOf('ben', 'the feed of ben'));
      await turns();
      device.start();
      expect(await device.offline('/feed')).toBe('the feed of ben');
    },
  );
});
