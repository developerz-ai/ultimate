// The window's own rules, without a socket: order is the registration's, values are the store's,
// a `delete` costs this window the row and nobody else, and a closed window holds nothing.

import { describe, expect, test } from 'bun:test';
import type { Row } from '@ultimat3/core';
import { type Registration, RowWindows, unnamedType } from './live-rows';
import { RecordStore } from './record-store';

function registration(name: string): Registration & { readonly seen: number[] } {
  const seen: number[] = [];
  return {
    sid: `sid-${name}`,
    name,
    input: null,
    type: unnamedType(name),
    ids: [],
    cursor: null,
    state: 'loading',
    error: undefined,
    notify: () => {
      seen.push(seen.length);
    },
    seen,
  };
}

describe('RowWindows', () => {
  test('two windows over one entity render the same object, and one patch moves both', () => {
    const map = new RecordStore();
    const windows = new RowWindows(map);
    const feed = registration('liveFeed');
    const pinned = registration('livePinned');
    windows.open(feed);
    windows.open(pinned);

    windows.snapshot(feed, 'posts', [
      { id: 'p1', likes: 1 },
      { id: 'p2', likes: 0 },
    ]);
    windows.snapshot(pinned, 'posts', [{ id: 'p1', likes: 1 }]);
    expect(windows.rows(feed)[0]).toBe(windows.rows(pinned)[0] as Row);

    windows.patch(feed, [{ op: 'update', id: 'p1', row: { likes: 2 }, lsn: 'a' }]);
    expect(windows.rows(pinned)[0]?.['likes']).toBe(2);
    // The other window heard about it exactly once, and only because it holds that row.
    expect(pinned.seen).toHaveLength(2);
  });

  test('shows a column named __proto__, its next value, and that it is gone', () => {
    const windows = new RowWindows(new RecordStore());
    const feed = registration('liveFeed');
    windows.open(feed);
    const named = (value: number): Row => JSON.parse(`{"__proto__":{"k":${String(value)}}}`) as Row;
    const shown = (): string => JSON.stringify(windows.rows(feed));
    windows.snapshot(feed, 'posts', [{ id: 'p1' }]);
    windows.patch(feed, [{ op: 'update', id: 'p1', row: named(1) as never, lsn: 'a' }]);
    expect(shown()).toBe('[{"id":"p1","__proto__":{"k":1}}]');
    windows.patch(feed, [{ op: 'update', id: 'p1', row: named(2) as never, lsn: 'b' }]);
    expect(shown()).toBe('[{"id":"p1","__proto__":{"k":2}}]');
    windows.snapshot(feed, 'posts', [{ id: 'p1' }]);
    expect(shown()).toBe('[{"id":"p1"}]');
  });

  test('a window is not told about a row it does not hold', () => {
    const map = new RecordStore();
    const windows = new RowWindows(map);
    const feed = registration('liveFeed');
    const pinned = registration('livePinned');
    windows.open(feed);
    windows.open(pinned);

    windows.snapshot(feed, 'posts', [{ id: 'p1', likes: 1 }]);
    windows.snapshot(pinned, 'posts', [{ id: 'p2', likes: 1 }]);
    const before = pinned.seen.length;

    windows.patch(feed, [{ op: 'update', id: 'p1', row: { likes: 9 }, lsn: 'a' }]);
    expect(pinned.seen).toHaveLength(before);
  });

  test('a unnamed type shares nothing: the same id in two unnamed windows is two rows', () => {
    const map = new RecordStore();
    const windows = new RowWindows(map);
    const feed = registration('liveFeed');
    const pinned = registration('livePinned');
    windows.open(feed);
    windows.open(pinned);

    windows.snapshot(feed, null, [{ id: 'p1', likes: 1 }]);
    windows.snapshot(pinned, null, [{ id: 'p1', likes: 7 }]);

    expect(windows.rows(feed)[0]?.['likes']).toBe(1);
    expect(windows.rows(pinned)[0]?.['likes']).toBe(7);
  });

  test('the first snapshot upgrades a unnamed type to the entity the server named', () => {
    const map = new RecordStore();
    const windows = new RowWindows(map);
    const feed = registration('liveFeed');
    windows.open(feed);

    windows.patch(feed, [{ op: 'insert', id: 'p1', row: { id: 'p1', likes: 1 }, lsn: 'a' }]);
    expect(feed.type).toBe(unnamedType('liveFeed'));

    windows.snapshot(feed, 'posts', [{ id: 'p1', likes: 1 }]);
    expect(feed.type).toBe('posts');
    // The unnamed type was released with the old window: nothing is left under it.
    expect(map.size).toBe(1);
  });

  test('a delete costs this window the row; a window still holding it keeps it', () => {
    const map = new RecordStore();
    const windows = new RowWindows(map);
    const feed = registration('liveFeed');
    const pinned = registration('livePinned');
    windows.open(feed);
    windows.open(pinned);
    windows.snapshot(feed, 'posts', [{ id: 'p1', likes: 1 }]);
    windows.snapshot(pinned, 'posts', [{ id: 'p1', likes: 1 }]);

    windows.patch(feed, [{ op: 'delete', id: 'p1', row: null, lsn: 'a' }]);
    expect(windows.rows(feed)).toEqual([]);
    expect(windows.rows(pinned)).toHaveLength(1);

    windows.patch(pinned, [{ op: 'delete', id: 'p1', row: null, lsn: 'b' }]);
    expect(map.size).toBe(0); // the last holder left, so the row is not retained forever
  });

  test('an insert with an index lands at that position, and one already held keeps its own', () => {
    const map = new RecordStore();
    const windows = new RowWindows(map);
    const feed = registration('liveFeed');
    windows.open(feed);
    windows.snapshot(feed, 'posts', [
      { id: 'p1', likes: 1 },
      { id: 'p2', likes: 2 },
    ]);

    windows.patch(feed, [
      { op: 'insert', id: 'p0', row: { id: 'p0', likes: 0 }, lsn: 'a', index: 0 },
      { op: 'update', id: 'p2', row: { likes: 5 }, lsn: 'a', index: 0 },
    ]);

    expect(windows.rows(feed).map((row) => row['id'])).toEqual(['p0', 'p1', 'p2']);
  });

  test('a column the server left out of a row it sent whole leaves the screen', () => {
    const map = new RecordStore();
    const windows = new RowWindows(map);
    const [feed, twin] = [registration('liveFeed'), registration('liveFeed')];
    windows.open(feed);
    windows.open(twin);
    const whole = { id: 'p1', likes: 1, nick: 'shown' };
    const again = (lsn: string) =>
      [
        { op: 'delete', id: 'p1', row: null, lsn },
        { op: 'insert', id: 'p1', row: { id: 'p1', likes: 2 }, lsn, index: 0 },
      ] as const;
    for (const each of [feed, twin]) windows.snapshot(each, 'posts', [whole]);

    windows.patch(feed, again('a'));
    // The other window was told that column and nothing since: it is still shown there.
    expect(windows.rows(twin)).toEqual([{ ...whole, likes: 2 }]);
    windows.patch(twin, again('b'));
    for (const each of [feed, twin]) expect(windows.rows(each)).toEqual([{ id: 'p1', likes: 2 }]);

    // One an update brought back goes the same way, by a snapshot too.
    windows.patch(feed, [{ op: 'update', id: 'p1', row: { nick: 'back' }, lsn: 'c' }]);
    expect(windows.rows(feed)).toEqual([{ id: 'p1', likes: 2, nick: 'back' }]);
    windows.snapshot(feed, 'posts', [{ id: 'p1', likes: 2 }]);
    expect(windows.rows(feed)).toEqual([{ id: 'p1', likes: 2 }]);
  });

  test('and one that another window shows of that row stays, whoever closes', () => {
    const map = new RecordStore();
    const windows = new RowWindows(map);
    const [feed, detail] = [registration('liveFeed'), registration('livePost')];
    windows.open(feed);
    const close = windows.open(detail);
    windows.snapshot(feed, 'posts', [{ id: 'p1', nick: 'shown' }]);
    windows.snapshot(detail, 'posts', [{ id: 'p1', nick: 'shown', body: 'long' }]);
    windows.snapshot(feed, 'posts', [{ id: 'p1' }]);
    expect(windows.rows(detail)).toEqual([{ id: 'p1', nick: 'shown', body: 'long' }]);
    close();
    windows.snapshot(feed, 'posts', [{ id: 'p1', nick: 'shown' }]);
    windows.snapshot(feed, 'posts', [{ id: 'p1' }]);
    expect(windows.rows(feed)[0]).not.toHaveProperty('nick');
  });

  test('and goes with the last window that shows it, however that one lets go of the row', () => {
    const LEAVES: Readonly<Record<string, (windows: RowWindows, twin: Registration) => void>> = {
      'the row leaves it': (windows, twin) =>
        windows.patch(twin, [{ op: 'delete', id: 'p1', row: null, lsn: 'b' }]),
      'a snapshot without the row': (windows, twin) => windows.snapshot(twin, 'posts', []),
      'its rows are of another type': (windows, twin) =>
        windows.snapshot(twin, 'notes', [{ id: 'p1', nick: 'a note’s own' }]),
    };
    for (const [what, leave] of [...Object.entries(LEAVES), ['it closes', undefined] as const]) {
      const windows = new RowWindows(new RecordStore());
      const [feed, twin] = [registration('liveFeed'), registration('liveFeed')];
      windows.open(feed);
      const close = windows.open(twin);
      const whole = { id: 'p1', likes: 1, nick: 'shown', body: 'long' };
      windows.snapshot(feed, 'posts', [{ id: 'p1', likes: 1, nick: 'shown' }]);
      windows.snapshot(twin, 'posts', [whole]);
      windows.snapshot(feed, 'posts', [{ id: 'p1', likes: 1 }]);
      expect({ what, row: windows.rows(feed)[0] }).toEqual({ what, row: whole });
      if (leave === undefined) close();
      else leave(windows, twin);
      // Only what a window was told is gone: nobody said that of the other column.
      expect({ what, row: windows.rows(feed)[0] }).toEqual({
        what,
        row: { id: 'p1', likes: 1, body: 'long' },
      });
    }
  });

  test('and goes with that one though the window that was told of it closed before', () => {
    const windows = new RowWindows(new RecordStore());
    const [told, showing, other] = ['liveFeed', 'livePost', 'liveNames'].map(registration) as [
      ReturnType<typeof registration>,
      ReturnType<typeof registration>,
      ReturnType<typeof registration>,
    ];
    const [closeTold, closeShowing] = [told, showing, other].map((each) => windows.open(each));
    for (const each of [told, showing]) {
      windows.snapshot(each, 'posts', [{ id: 'p1', nick: 'shown' }]);
    }
    windows.snapshot(told, 'posts', [{ id: 'p1' }]);
    windows.snapshot(other, 'posts', [{ id: 'p1' }]);
    closeTold?.();
    expect(windows.rows(showing)).toEqual([{ id: 'p1', nick: 'shown' }]);
    closeShowing?.();
    expect(windows.rows(other)).toEqual([{ id: 'p1' }]);
  });

  test('closing releases every row it held — an unmounted component is not a leak', () => {
    const map = new RecordStore();
    const windows = new RowWindows(map);
    const feed = registration('liveFeed');
    const close = windows.open(feed);
    windows.snapshot(feed, 'posts', [{ id: 'p1', likes: 1 }]);
    expect(map.size).toBe(1);

    close();
    expect(map.size).toBe(0);
    expect(windows.rows(feed)).toEqual([]);

    // And it stops listening: a later write reaches nobody.
    const seen = feed.seen.length;
    map.retain('posts', 'p1');
    map.merge('posts', 'p1', { likes: 3 });
    expect(feed.seen).toHaveLength(seen);
  });

  test('a re-snapshot replaces the window without dropping a row it keeps', () => {
    const map = new RecordStore();
    const windows = new RowWindows(map);
    const feed = registration('liveFeed');
    windows.open(feed);
    windows.snapshot(feed, 'posts', [
      { id: 'p1', likes: 1 },
      { id: 'p2', likes: 2 },
    ]);
    windows.snapshot(feed, 'posts', [{ id: 'p2', likes: 3 }]);

    expect(windows.rows(feed)).toEqual([{ id: 'p2', likes: 3 }]);
    expect(map.size).toBe(1);
  });
});

describe('RowWindows — keyed by the server', () => {
  test('a snapshot with keys holds records under them; a keyed patch folds into the same record', () => {
    const store = new RecordStore();
    const windows = new RowWindows(store);
    const feed = registration('liveLikes');
    windows.open(feed);
    windows.snapshot(feed, 'likes', [{ id: 'row-1', n: 1 }], ['p1:u1']);
    expect(store.peek('likes', 'p1:u1')).toEqual({ id: 'row-1', n: 1 });
    expect(store.peek('likes', 'row-1')).toBeUndefined();

    windows.patch(feed, [{ op: 'update', id: 'row-1', key: 'p1:u1', row: { n: 2 }, lsn: 'a' }]);
    expect(windows.rows(feed)).toEqual([{ id: 'row-1', n: 2 }]);
  });
});
