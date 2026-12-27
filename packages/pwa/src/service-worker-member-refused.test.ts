// `personalPages: 'last-member'` on a disk that refuses: writing down whose the device is, taking that
// note away, removing the pages of the member before, in every combination, and the worker stopped
// and started at every point between them. Her page is never shown, but in the one order named below.

import { describe, expect, test } from 'bun:test';
import { pageOf, sharedDevice, turns } from './service-worker-last-member-fixture';

type Device = Awaited<ReturnType<typeof sharedDevice>>;

const OFFLINE = 'bytes for /offline';

interface Refused {
  readonly write: boolean;
  readonly unwrite: boolean;
  readonly remove: boolean;
}

/** The disk refuses from here on, until the answer is called. */
function refuse(device: Device, refused: Refused): () => void {
  const note = device.sw.caches.get('x-runtime-build-1');
  if (note === undefined) return expect.unreachable('the worker has written nothing down');
  const { caches } = device.sw;
  const no = (): never => {
    throw new DOMException('the disk is full', 'UnknownError');
  };
  const write = note.put.bind(note);
  const unwrite = note.delete.bind(note);
  const remove = caches.delete.bind(caches);
  if (refused.write) note.put = async () => no();
  if (refused.unwrite) note.delete = async () => no();
  if (refused.remove) caches.delete = no;
  return () => {
    note.put = write;
    note.delete = unwrite;
    caches.delete = remove;
  };
}

const BOTH = [false, true] as const;
const TABLE = BOTH.flatMap((write) =>
  BOTH.flatMap((unwrite) => BOTH.map((remove): Refused => ({ write, unwrite, remove }))),
);
const ORDERS = (['ben answers', 'ana signs out'] as const).flatMap((event) =>
  BOTH.flatMap((before) =>
    BOTH.flatMap((after) => BOTH.map((healed) => ({ event, before, after, healed }))),
  ),
);

describe("personalPages: 'last-member', on a disk that refuses", () => {
  test.each(TABLE)('write $write, unwrite $unwrite, remove $remove', async (refused) => {
    for (const order of ORDERS) {
      const device = await sharedDevice();
      const heal = refuse(device, refused);
      if (order.before) device.start();
      if (order.event === 'ben answers') await device.answer('/about', () => pageOf('ben', 'ben'));
      else await device.sw.message({ type: 'clear-pages' }).catch(() => {});
      if (order.after) device.start();
      if (order.healed) heal();
      // Nothing on the disk has changed since she was here, and the worker that knew is gone: no
      // later one can tell. While the disk still refuses it can, and shows nothing.
      const untold = refused.write && refused.unwrite && refused.remove;
      const shown = untold && order.after && order.healed ? 'the feed of ana' : OFFLINE;
      expect([order, await device.offline('/feed')]).toEqual([order, shown]);

      // The next answer on a disk that takes it settles all that was left.
      heal();
      await device.answer('/feed', () => pageOf('ben', 'the feed of ben'));
      expect([order, await device.offline('/feed')]).toEqual([order, 'the feed of ben']);
      expect([order, device.partitions()]).toEqual([order, ['x-pages-build-1~ben']]);
      device.start();
      expect([order, await device.offline('/feed')]).toEqual([order, 'the feed of ben']);
    }
  });

  test('a member who cannot be written down has no page offline, in this run neither', async () => {
    const device = await sharedDevice();
    const heal = refuse(device, { write: true, unwrite: false, remove: false });
    await device.answer('/feed', () => pageOf('ben', 'the feed of ben'));
    expect(await device.offline('/feed')).toBe(OFFLINE);
    expect(device.partitions()).toEqual([]);
    heal();
    await turns();
    expect(await device.offline('/feed')).toBe(OFFLINE);
  });

  test('her own pages stay as they are for a worker that hears her, whatever the disk refuses', async () => {
    const device = await sharedDevice();
    refuse(device, { write: true, unwrite: true, remove: true });
    device.start();
    await device.answer('/pay', () => pageOf('ana', 'pay ana'));
    expect(await device.offline('/feed')).toBe('the feed of ana');
  });
});
